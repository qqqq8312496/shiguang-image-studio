const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function makePng(page, width, height, color) {
  await page.setContent(
    `<html><body style="margin:0;width:${width}px;height:${height}px;background:${color};display:grid;place-items:center;color:#fff;font-family:sans-serif;font-size:28px;">${width}x${height}</body></html>`
  );
  return page.screenshot({ clip: { x: 0, y: 0, width, height } });
}

(async () => {
  fs.mkdirSync('test-results', { recursive: true });
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const fixturePage = await browser.newPage({ viewport: { width: 800, height: 800 } });
    const portraitPng = await makePng(fixturePage, 300, 400, 'linear-gradient(135deg,#8d65d6,#df9c7a)');
    const landscapePng = await makePng(fixturePage, 400, 225, 'linear-gradient(135deg,#35668c,#6db5a1)');
    const refOne = await makePng(fixturePage, 120, 120, '#9966cc');
    const refTwo = await makePng(fixturePage, 120, 120, '#338877');
    await fixturePage.close();

    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    const calls = [];
    let primaryShouldFail = true;
    let pollCount = 0;

    await page.route('https://primary.invalid/**', async (route) => {
      const req = route.request();
      const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      calls.push({
        host: 'primary.invalid',
        path: new URL(req.url()).pathname,
        auth: req.headers().authorization,
        body: req.postData(),
      });
      if (primaryShouldFail) {
        return route.fulfill({
          status: 503,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'primary overloaded' } }),
        });
      }
      return route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({ data: [{ b64_json: portraitPng.toString('base64') }] }),
      });
    });

    await page.route('https://backup.invalid/**', async (route) => {
      const req = route.request();
      const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const pathname = new URL(req.url()).pathname;
      calls.push({
        host: 'backup.invalid',
        path: pathname,
        auth: req.headers().authorization,
        body: req.postData(),
      });
      if (pathname.includes('/tasks/')) {
        pollCount++;
        return route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({
            status: pollCount >= 2 ? 'SUCCESS' : 'IN_PROGRESS',
            ...(pollCount >= 2 ? { data: [{ b64_json: portraitPng.toString('base64') }] } : {}),
          }),
        });
      }
      if (pathname.endsWith('/async')) {
        return route.fulfill({
          status: 200,
          headers,
          contentType: 'application/json',
          body: JSON.stringify({ task_id: 'backup-task-01' }),
        });
      }
      return route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: JSON.stringify({ data: [{ b64_json: landscapePng.toString('base64') }] }),
      });
    });

    await page.route('https://kuaiaiapi.com/**', async (route) => {
      const req = route.request();
      const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      };
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const pathname = new URL(req.url()).pathname;
      if (req.headers().authorization === 'Bearer shiguang-route-check-invalid-key') {
        // Return 415 for edits/async and 422 for generations/async to verify broadened probe tolerance.
        const status = pathname.includes('/edits/') ? 415 : 422;
        return route.fulfill({ status, headers, contentType: 'application/json', body: '{}' });
      }
      return route.fulfill({ status: 401, headers });
    });

    const targetUrl = process.env.TEST_URL || 'http://127.0.0.1:8765/';
    await page.goto(targetUrl);
    await page.waitForFunction(() => !document.querySelector('#composerFields').disabled);

    // 1. Multi-profile setup (Primary + Backup), keeping keys out of shiguang.profiles & shiguang.draft
    await page.locator('#settingsOpen').click();
    await page.locator('#profileName').fill('主源 · Sunburst');
    await page.locator('#baseUrl').fill('https://primary.invalid');
    await page.locator('#apiKey').fill('primary-secret-key');
    await page.locator('#rememberKey').check();
    await page.locator('#model').fill('gpt-image-2.6-sunburst');
    await page.locator('#settingsForm button[type=submit]').click();

    await page.locator('#settingsOpen').click();
    await page.locator('#addProfile').click();
    await page.locator('#profileName').fill('备用 · Direct');
    await page.locator('#baseUrl').fill('https://backup.invalid');
    await page.locator('#apiKey').fill('backup-secret-key');
    await page.locator('#rememberKey').check();
    await page.locator('#model').fill('gpt-image-2.5');
    await page.locator('#settingsForm button[type=submit]').click();

    // Switch quick profile back to Primary so Primary is the active global profile
    await page.locator('#quickProfileSelect').selectOption({ index: 0 });
    assert.equal(await page.locator('#modelLabel').innerText(), 'gpt-image-2.6-sunburst');

    // Verify keys are NOT leaked into shiguang.profiles
    const profilesJson = await page.evaluate(() => localStorage.getItem('shiguang.profiles'));
    assert.ok(!profilesJson.includes('primary-secret-key'));
    assert.ok(!profilesJson.includes('backup-secret-key'));

    // 2. Reference reordering + SHA-256 deduplication in IndexedDB blobs
    await page.locator('#fileInput').setInputFiles([
      { name: 'first.png', mimeType: 'image/png', buffer: refOne },
      { name: 'second.png', mimeType: 'image/png', buffer: refTwo },
    ]);
    await page.waitForFunction(() => document.querySelectorAll('.reference').length === 2);
    await page.locator('.reference').first().locator('.ref-move').nth(1).click();
    const firstAltAfterSwap = await page.locator('.reference img').first().getAttribute('alt');
    assert.ok(firstAltAfterSwap.includes('second.png'), 'Reference image order should swap');

    // 3. Size normalization (1728 × 2304 -> 1728x2304) & generation failure on Primary
    await page.locator('#size').fill('1728 × 2304');
    await page.locator('#size').blur();
    assert.equal(await page.locator('#size').inputValue(), '1728x2304');

    await page.locator('#prompt').fill('古风系列 3:4 竖版电影感人像，暖光室内。');
    await page.locator('#count').fill('2');
    await page.locator('#generate').click();
    await page.waitForFunction(() => !document.querySelector('#generate').disabled);

    assert.equal(await page.locator('.image-card').count(), 2);
    const firstCard = page.locator('.image-card').first();
    const secondCard = page.locator('.image-card').nth(1);

    // Open <details> ("更多") on second card BEFORE retrying first card to verify partial DOM patching!
    await secondCard.locator('.result-more summary').click();
    assert.equal(await secondCard.locator('.result-more').getAttribute('open'), '');

    // 4. Switch API profile directly on first failed card -> Backup, retry ONLY that card
    const cardSelect = firstCard.locator('.card-profile-select');
    const backupValue = await cardSelect
      .locator('option')
      .evaluateAll((opts) => opts.find((o) => o.textContent.includes('备用 · Direct'))?.value);
    assert.ok(backupValue, 'Backup profile must appear in card dropdown');
    await cardSelect.selectOption(backupValue);
    assert.equal(await firstCard.locator('.card-retry-btn').innerText(), '换源重试');

    page.once('dialog', (d) => d.accept());
    await firstCard.locator('.card-retry-btn').click();
    await page.waitForFunction(() => !document.querySelector('#generate').disabled);

    // First card succeeded via backup.invalid, while second card's <details> remained open!
    assert.equal(await firstCard.locator('img').count(), 1);
    assert.ok((await firstCard.locator('.card-model-tag').innerText()).includes('gpt-image-2.5'));
    assert.equal(await secondCard.locator('.result-more').getAttribute('open'), '');

    // Global active profile must still be Primary (untouched by card-level switch!)
    assert.equal(await page.locator('#modelLabel').innerText(), 'gpt-image-2.6-sunburst');

    const backupCall = calls.find((c) => c.host === 'backup.invalid');
    assert.ok(backupCall, 'Retry should hit backup.invalid');
    assert.equal(backupCall.auth, 'Bearer backup-secret-key');

    // 5. Generate another batch (portrait 3:4 & landscape 16:9) for rich visual gallery + SHA-256 dedup check
    primaryShouldFail = false;
    await page.locator('#count').fill('2');
    await page.locator('#generate').click();
    await page.waitForFunction(() => !document.querySelector('#generate').disabled);

    // Check IndexedDB blobs store has deduplicated refs (only 2 unique blobs stored across 2 batches = 4 refs!)
    const blobCount = await page.evaluate(async () => {
      const db = await new Promise((r) => {
        const q = indexedDB.open('shiguang-studio');
        q.onsuccess = () => r(q.result);
      });
      const count = await new Promise((r) => {
        const q = db.transaction('blobs').objectStore('blobs').count();
        q.onsuccess = () => r(q.result);
      });
      db.close();
      return count;
    });
    assert.equal(blobCount, 2, 'Identical reference images across batches should be SHA-256 deduplicated');

    // Switch to "所有创作" (Shortest-Column Masonry by default) and test mixed ratios + zoom controls
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.locator('#batchSelect').selectOption('');
    await page.locator('.reference .ref-delete').first().click();
    await page.locator('.reference .ref-delete').first().click();

    // Seed an extra mixed batch (3 landscape 16:9 + 4 portrait 2:3) right on top to verify zero-gap shortest-column placement
    await page.evaluate(
      async ({ landBytes, portBytes }) => {
        const landBlob = new Blob([new Uint8Array(landBytes)], { type: 'image/png' });
        const portBlob = new Blob([new Uint8Array(portBytes)], { type: 'image/png' });
        const db = await new Promise((r) => {
          const q = indexedDB.open('shiguang-studio');
          q.onsuccess = () => r(q.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction('batches', 'readwrite');
          tx.objectStore('batches').put({
            id: 'mixed-masonry-test',
            created: Date.now() + 5000,
            prompt: '混排瀑布流测试：3张横图 + 4张竖图',
            refs: [],
            config: { model: 'gpt-image-2.6-sunburst', baseUrl: 'https://primary.invalid' },
            size: '2048x1152',
            quality: 'high',
            concurrency: 1,
            items: [
              { id: 'm1', number: 1, status: 'done', blob: landBlob, width: 400, height: 225, name: 'm1.png' },
              { id: 'm2', number: 2, status: 'done', blob: landBlob, width: 400, height: 225, name: 'm2.png' },
              { id: 'm3', number: 3, status: 'done', blob: landBlob, width: 400, height: 225, name: 'm3.png' },
              { id: 'm4', number: 4, status: 'done', blob: portBlob, width: 300, height: 400, name: 'm4.png' },
              { id: 'm5', number: 5, status: 'done', blob: portBlob, width: 300, height: 400, name: 'm5.png' },
              { id: 'm6', number: 6, status: 'done', blob: portBlob, width: 300, height: 400, name: 'm6.png' },
              { id: 'm7', number: 7, status: 'done', blob: portBlob, width: 300, height: 400, name: 'm7.png' },
            ],
          });
          tx.oncomplete = resolve;
          tx.onerror = reject;
        });
        db.close();
      },
      { landBytes: Array.from(landscapePng), portBytes: Array.from(portraitPng) }
    );
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#composerFields').disabled);

    assert.equal(await page.locator('.masonry-grid').count(), 1);
    assert.equal(await page.locator('.masonry-col').count(), 5);
    assert.equal(await page.locator('#zoomReset').innerText(), '5列');

    // Verify m6 sits directly under m1 (shortest column after first 5 cards), eliminating the landscape gap!
    const masonryBoxes = await page.evaluate(() => {
      const m1 = document.querySelector('[data-item-id="m1"]').getBoundingClientRect();
      const m6 = document.querySelector('[data-item-id="m6"]').getBoundingClientRect();
      const m4 = document.querySelector('[data-item-id="m4"]').getBoundingClientRect();
      return { m1, m6, m4 };
    });
    assert.ok(
      Math.abs(masonryBoxes.m6.left - masonryBoxes.m1.left) < 2 &&
        masonryBoxes.m6.top < masonryBoxes.m4.bottom &&
        masonryBoxes.m6.top - masonryBoxes.m1.bottom <= 22,
      `m6 should tuck directly under landscape m1: ${JSON.stringify(masonryBoxes)}`
    );

    await page.locator('#themeToggle').click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await page.screenshot({ path: 'test-results/v4-desktop-masonry-5col-dark.png', fullPage: true });

    // Zoom out to 7 cols (compact/dense) & 8 cols (dense)
    await page.locator('#zoomOut').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '6列');
    await page.locator('#zoomOut').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '7列');
    assert.equal(await page.locator('.masonry-col').count(), 7);
    assert.ok(['compact', 'dense'].includes(await page.locator('#gallery').getAttribute('data-card-tier')));
    await page.screenshot({ path: 'test-results/v4-desktop-masonry-7col-dark.png', fullPage: true });

    // Zoom in to 3 cols (large full cards)
    await page.locator('#zoomIn').click();
    await page.locator('#zoomIn').click();
    await page.locator('#zoomIn').click();
    await page.locator('#zoomIn').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '3列');
    assert.equal(await page.locator('#gallery').getAttribute('data-card-tier'), 'full');
    await page.screenshot({ path: 'test-results/v4-desktop-masonry-3col-dark.png', fullPage: true });

    // Reset zoom back to 5 cols, then zoom out to 7 cols and reload to verify persistence
    await page.locator('#zoomReset').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '5列');
    await page.locator('#zoomOut').click();
    await page.locator('#zoomOut').click();
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#composerFields').disabled);
    assert.equal(await page.locator('#zoomReset').innerText(), '7列');

    // Switch to Mobile 390px: independent mobile col count starts at 1列, can zoom to 2列/3列 without horizontal overflow
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.locator('#zoomReset').innerText(), '1列');
    await page.locator('#zoomOut').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '2列');
    assert.equal(await page.locator('.masonry-col').count(), 2);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.screenshot({ path: 'test-results/v4-mobile-2col-dark.png', fullPage: true });
    await page.locator('#zoomReset').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '1列');

    // Back to Desktop 1920px, reset to 5列, switch to Grouped View and verify paired 2-image batches & delete
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.locator('#zoomReset').click();
    assert.equal(await page.locator('#zoomReset').innerText(), '5列');

    // Remove seeded mixed-masonry-test batch so grouped-view pairing test runs on the 2-image batches
    page.once('dialog', (d) => d.accept());
    await page.locator('#batchSelect').selectOption('mixed-masonry-test');
    await page.locator('#deleteBatch').click();
    await page.waitForFunction(() => document.querySelectorAll('#batchSelect option').length === 3);

    await page.locator('#viewGrouped').click();
    assert.equal(await page.locator('.batch-group').count(), 2);
    const groupBoxes = await page
      .locator('.batch-group')
      .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()));
    assert.ok(
      Math.abs(groupBoxes[0].top - groupBoxes[1].top) < 10 && groupBoxes[1].left > groupBoxes[0].left,
      `Compact 2-image batches should sit side-by-side on wide screen: ${JSON.stringify(groupBoxes)}`
    );

    // 6. History search & Delete batch
    await page.locator('#historySearch').fill('没有的关键词XYZ');
    assert.equal(await page.locator('.image-card').count(), 0);
    await page.locator('#historySearch').fill('');
    assert.equal(await page.locator('.batch-group').count(), 2);

    page.once('dialog', (d) => d.accept());
    await page.locator('.batch-group').first().getByRole('button', { name: '删除本组' }).click();
    await page.waitForFunction(() => document.querySelectorAll('.batch-group').length === 1);

    // 7. Immersive Preview 1:1 Zoom toggle
    await page.locator('.image-card img').first().click();
    await page.locator('#preview').waitFor({ state: 'visible' });
    await page.locator('#previewZoom').click();
    assert.ok(await page.locator('#previewStage').evaluate((el) => el.classList.contains('zoomed')));
    await page.locator('[data-close=preview]').click();

    // 8. API unit checks: kuaiaiapi.com without www, 415/422 probe tolerance, base64 NOT written to checkpoint, extractRecoveryFromText
    const apiUnit = await page.evaluate(async () => {
      const {
        defaults,
        extractRecoveryFromText,
        normalizeSize,
        resolveSubmissionPath,
        submissionPath,
      } = await import('./api.js?v=20261211-studio4');

      const noWww = submissionPath({ ...defaults, baseUrl: 'https://kuaiaiapi.com' }, false);
      const probe422 = await resolveSubmissionPath(
        { ...defaults, baseUrl: 'https://kuaiaiapi.com' },
        false,
        new AbortController().signal
      );
      const probe415 = await resolveSubmissionPath(
        { ...defaults, baseUrl: 'https://kuaiaiapi.com' },
        true,
        new AbortController().signal
      );
      const recJson = extractRecoveryFromText('log: {"data":[{"url":"https://cdn.invalid/pic.png?t=1"}]}');
      const recId = extractRecoveryFromText('status=SUCCESS task_id=task_abc_9988');
      return {
        noWww,
        probe422,
        probe415,
        recJson,
        recId,
        norm: normalizeSize(' 1728 × 2304 '),
      };
    });

    assert.equal(apiUnit.noWww, '/v1/images/generations/async');
    assert.equal(apiUnit.probe422, '/v1/images/generations/async');
    assert.equal(apiUnit.probe415, '/v1/images/edits/async');
    assert.deepEqual(apiUnit.recJson, { ref: 'https://cdn.invalid/pic.png?t=1' });
    assert.deepEqual(apiUnit.recId, { taskId: 'task_abc_9988' });
    assert.equal(apiUnit.norm, '1728x2304');

    // Verify no inline base64 strings were checkpointed into IDB batches
    const hasInlineB64Checkpoint = await page.evaluate(async () => {
      const db = await new Promise((r) => {
        const q = indexedDB.open('shiguang-studio');
        q.onsuccess = () => r(q.result);
      });
      const all = await new Promise((r) => {
        const q = db.transaction('batches').objectStore('batches').getAll();
        q.onsuccess = () => r(q.result);
      });
      db.close();
      return JSON.stringify(all).includes('data:image') || all.some((b) => b.items.some((i) => i.recovery?.ref));
    });
    assert.equal(hasInlineB64Checkpoint, false, 'Inline base64 must not be checkpointed into IDB');

    assert.deepEqual(errors, []);
    console.log(
      'PASS: multi-profile management, per-card retry with profile switching, partial polling patch, SHA-256 blob dedup, reference reorder, search, batch delete, darkroom theme, 1:1 preview zoom, 415/422 & no-www routing, log recovery extraction.'
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

import {
  defaults,
  endpoint,
  extractRecoveryFromText,
  generateImage,
  isRejectedRequest,
  normalizeSize,
  resolveSubmissionPath,
} from './api.js?v=20261211-studio4';

const $ = (id) => document.getElementById(id);

const states = {
  queued: '等待生成',
  running: '正在生成',
  done: '已完成',
  error: '生成失败',
  unknown: '结果待确认',
  recoverable: '结果待获取',
  stopped: '已停止',
};

const draftFields = ['prompt', 'size', 'quality', 'count', 'concurrency'];
const typographyFields = [
  ['promptFontSize', '--prompt-font-size', '14', 'px'],
  ['promptLineHeight', '--prompt-line-height', '1.6', ''],
  ['promptLetterSpacing', '--prompt-letter-spacing', '0', 'px'],
];

const STORAGE_KEYS = {
  draft: 'shiguang.draft',
  typography: 'shiguang.promptTypography',
  config: 'shiguang.config',
  apiKey: 'shiguang.apiKey',
  profiles: 'shiguang.profiles',
  activeProfileId: 'shiguang.activeProfileId',
  apiKeys: 'shiguang.apiKeys',
  theme: 'shiguang.theme',
  compressRefs: 'shiguang.compressRefs',
  galleryView: 'shiguang.galleryView',
  desktopCols: 'shiguang.desktopCols',
  mobileCols: 'shiguang.mobileCols',
};

let profiles = [];
let activeProfileId = '';
let editingProfileId = '';
const profileKeys = new Map();

let config = { ...defaults };
let key = '';
let rememberKey = false;

let refs = [];
let batches = [];
let selected = '';
let searchQuery = '';
let galleryView = 'grid';
let desktopCols = null;
let mobileCols = null;
let lastLayoutKey = '';
let active = null;
let submitting = false;
let deleting = false;
let directory = null;
let previewItem = null;
let db = null;
let wakeLock = null;

const urls = new Map();
const blobHashCache = new WeakMap();
let interruptedToResume = [];
let recoveryTarget = null;
let promptBatch = null;

let restoringDraft = true;
let draftDBPromise = null;
let draftTextError = false;
let draftRefsError = false;

/* ---------------- Theme ---------------- */

function applyTheme(theme, persist = false) {
  const mode = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = mode;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.content = mode === 'dark' ? '#101015' : '#f6f4ef';
  $('themeToggle').textContent = mode === 'dark' ? '☀ 画册' : '☾ 暗房';
  $('themeToggle').setAttribute(
    'aria-label',
    mode === 'dark' ? '切换到浅色画册模式' : '切换到深色暗房模式'
  );
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.theme, mode);
    } catch {}
  }
}

try {
  applyTheme(localStorage.getItem(STORAGE_KEYS.theme) || 'light');
} catch {
  applyTheme('light');
}

$('themeToggle').onclick = () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  applyTheme(next, true);
};

/* ---------------- Gallery View, Zoom & Masonry Layout ---------------- */

function readSavedColCount(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
  } catch {
    return null;
  }
}

function computeGalleryLayout() {
  const isMobile = window.innerWidth <= 700;
  const resultsPane = $('resultsPane');
  const gallery = $('gallery');
  const fallbackWidth = Math.max(
    280,
    isMobile
      ? window.innerWidth - 28
      : window.innerWidth - (window.innerWidth >= 1500 ? 500 : window.innerWidth > 1050 ? 480 : 380)
  );
  const rawWidth =
    (gallery && gallery.clientWidth > 0 ? gallery.clientWidth : 0) ||
    (resultsPane && resultsPane.clientWidth > 0 ? resultsPane.clientWidth - (isMobile ? 28 : 40) : 0) ||
    fallbackWidth;
  const width = Math.max(260, rawWidth);

  const minCols = isMobile ? 1 : width < 560 ? 1 : 2;
  const maxCols = isMobile
    ? 3
    : Math.max(minCols + 1, Math.min(8, Math.floor((width + 12) / 155)));
  const defaultCols = isMobile
    ? 1
    : Math.max(minCols, Math.min(maxCols, Math.round((width + 16) / 270)));

  const saved = isMobile ? mobileCols : desktopCols;
  const cols = saved !== null ? Math.max(minCols, Math.min(maxCols, saved)) : defaultCols;
  const gap = cols >= 7 || (isMobile && cols >= 2) ? 10 : 16;
  const cardWidth = (width - gap * (cols - 1)) / cols;
  const tier = cardWidth >= 230 ? 'full' : cardWidth >= 175 ? 'compact' : 'dense';

  return { cols, minCols, maxCols, defaultCols, gap, cardWidth, tier, isMobile };
}

function updateZoomControls(layout) {
  const gallery = $('gallery');
  gallery.style.setProperty('--masonry-cols', String(layout.cols));
  gallery.style.setProperty('--gallery-gap', `${layout.gap}px`);
  gallery.dataset.cardTier = layout.tier;
  gallery.dataset.groupedCols = layout.cols <= 3 ? '1' : layout.cols >= 6 ? '3' : '2';

  $('zoomReset').textContent = `${layout.cols}列`;
  $('zoomOut').disabled = layout.cols >= layout.maxCols;
  $('zoomIn').disabled = layout.cols <= layout.minCols;
  lastLayoutKey = `${layout.cols}:${layout.tier}:${layout.isMobile}`;
}

function applyGalleryView(view, persist = false) {
  galleryView = view === 'grouped' ? 'grouped' : 'grid';
  for (const btn of $('viewSwitch').querySelectorAll('button[data-view]')) {
    const activeView = btn.dataset.view === galleryView;
    btn.classList.toggle('active', activeView);
    btn.setAttribute('aria-pressed', String(activeView));
  }
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.galleryView, galleryView);
    } catch {}
  }
}

function setZoomCols(nextCols) {
  const layout = computeGalleryLayout();
  const clamped = nextCols === null ? null : Math.max(layout.minCols, Math.min(layout.maxCols, nextCols));
  if (layout.isMobile) {
    mobileCols = clamped;
    try {
      if (clamped === null) localStorage.removeItem(STORAGE_KEYS.mobileCols);
      else localStorage.setItem(STORAGE_KEYS.mobileCols, String(clamped));
    } catch {}
  } else {
    desktopCols = clamped;
    try {
      if (clamped === null) localStorage.removeItem(STORAGE_KEYS.desktopCols);
      else localStorage.setItem(STORAGE_KEYS.desktopCols, String(clamped));
    } catch {}
  }
  renderGallery();
}

desktopCols = readSavedColCount(STORAGE_KEYS.desktopCols);
mobileCols = readSavedColCount(STORAGE_KEYS.mobileCols);
try {
  applyGalleryView(localStorage.getItem(STORAGE_KEYS.galleryView) || 'grid');
} catch {
  applyGalleryView('grid');
}
updateZoomControls(computeGalleryLayout());

$('viewSwitch').onclick = (e) => {
  const btn = e.target.closest('button[data-view]');
  if (!btn || btn.dataset.view === galleryView) return;
  applyGalleryView(btn.dataset.view, true);
  renderGallery();
};

$('zoomOut').onclick = () => {
  const layout = computeGalleryLayout();
  if (layout.cols < layout.maxCols) setZoomCols(layout.cols + 1);
};

$('zoomIn').onclick = () => {
  const layout = computeGalleryLayout();
  if (layout.cols > layout.minCols) setZoomCols(layout.cols - 1);
};

$('zoomReset').onclick = () => {
  setZoomCols(null);
};

function syncResponsiveGallery() {
  const layout = computeGalleryLayout();
  const nextKey = `${layout.cols}:${layout.tier}:${layout.isMobile}`;
  if (nextKey !== lastLayoutKey) {
    renderGallery();
  }
}

window.addEventListener('resize', syncResponsiveGallery);
if (typeof ResizeObserver !== 'undefined') {
  let resizeFrame = 0;
  const ro = new ResizeObserver(() => {
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      syncResponsiveGallery();
    });
  });
  ro.observe($('resultsPane'));
}

/* ---------------- Utilities ---------------- */

function toast(message) {
  const container = $('toasts');
  while (container.children.length >= 2) {
    container.firstElementChild.remove();
  }
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  container.append(el);
  setTimeout(() => el.remove(), 3800);
}

function element(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function urlFor(blob) {
  if (!urls.has(blob)) urls.set(blob, URL.createObjectURL(blob));
  return urls.get(blob);
}

function parseAspectRatio(sizeText) {
  const normalized = normalizeSize(sizeText);
  const match = normalized.match(/^(\d+)x(\d+)$/);
  if (!match) return { w: 4, h: 3, ratio: '4 / 3', orientation: 'landscape' };
  const w = Number(match[1]) || 4;
  const h = Number(match[2]) || 3;
  return {
    w,
    h,
    ratio: `${w} / ${h}`,
    orientation: w >= h ? 'landscape' : 'portrait',
  };
}

function sanitizeConfigObject(raw) {
  const merged = { ...defaults };
  if (!raw || typeof raw !== 'object') return merged;
  for (const field of Object.keys(defaults)) {
    if (raw[field] !== undefined) merged[field] = raw[field];
  }
  merged.timeout = Number(merged.timeout) || defaults.timeout;
  merged.pollSeconds = Number(merged.pollSeconds) || defaults.pollSeconds;
  if (!merged.extra || Array.isArray(merged.extra) || typeof merged.extra !== 'object') {
    merged.extra = {};
  }
  return merged;
}

function extractConfigOnly(profile) {
  const out = {};
  for (const field of Object.keys(defaults)) {
    out[field] = field === 'extra' ? structuredClone(profile.extra || {}) : profile[field];
  }
  return sanitizeConfigObject(out);
}

function defaultProfileName(cfg) {
  try {
    const host = new URL(cfg.baseUrl || defaults.baseUrl).hostname.replace(/^www\./, '');
    return `${host} · ${cfg.model || defaults.model}`;
  } catch {
    return '默认配置';
  }
}

/* ---------------- Draft & Typography Persistence ---------------- */

function draftStatus() {
  const warning = $('draftWarning');
  warning.hidden = !(draftTextError || draftRefsError);
  warning.textContent = warning.hidden ? '' : '草稿未完整保存，请检查浏览器存储。';
}

function saveDraftText() {
  if (restoringDraft) return;
  try {
    // Synchronous, small writes keep even the last keystroke across a quick refresh.
    localStorage.setItem(
      STORAGE_KEYS.draft,
      JSON.stringify(Object.fromEntries(draftFields.map((id) => [id, $(id).value])))
    );
    draftTextError = false;
  } catch {
    draftTextError = true;
  }
  draftStatus();
}

function draftDB() {
  if (!draftDBPromise) {
    draftDBPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open('shiguang-drafts', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('draft');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  return draftDBPromise;
}

async function saveDraftReferences() {
  if (restoringDraft) return;
  const snapshot = refs.map(({ name, blob, role }) => ({ name, blob, role }));
  try {
    const connection = await draftDB();
    await new Promise((resolve, reject) => {
      const tx = connection.transaction('draft', 'readwrite');
      tx.objectStore('draft').put(snapshot, 'references');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
    draftRefsError = false;
  } catch {
    draftRefsError = true;
  } finally {
    draftStatus();
  }
}

async function restoreDraft() {
  try {
    const draft = JSON.parse(localStorage.getItem(STORAGE_KEYS.draft) || 'null');
    if (draft && typeof draft === 'object') {
      if (typeof draft.prompt === 'string') $('prompt').value = draft.prompt.slice(0, 32000);
      if (typeof draft.size === 'string' && draft.size) $('size').value = draft.size;
      if (['high', 'medium', 'low', 'auto'].includes(draft.quality)) $('quality').value = draft.quality;
      for (const [id, max] of [
        ['count', 20],
        ['concurrency', 6],
      ]) {
        const n = Number(draft[id]);
        if (Number.isInteger(n) && n >= 1 && n <= max) $(id).value = n;
      }
    }
  } catch {
    draftTextError = true;
  }

  try {
    const connection = await draftDB();
    const saved = await new Promise((resolve, reject) => {
      const request = connection.transaction('draft').objectStore('draft').get('references');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (Array.isArray(saved)) {
      refs = saved
        .filter((r) => r && r.blob instanceof Blob)
        .slice(0, 16)
        .map((r) => ({
          name: typeof r.name === 'string' ? r.name : 'reference.png',
          blob: r.blob,
          role: ['free', 'subject', 'background', 'style'].includes(r.role) ? r.role : 'free',
        }));
    }
  } catch {
    draftRefsError = true;
  }

  try {
    $('compressRefs').checked = localStorage.getItem(STORAGE_KEYS.compressRefs) === '1';
  } catch {}

  updatePrompt();
  renderRefs();
  markRatio();
  $('countBadge').textContent = `${$('count').value} 张`;
  restoringDraft = false;
  $('composerFields').disabled = false;
  draftStatus();
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveDraftText();
  else if (document.visibilityState === 'visible' && active) acquireWakeLock();
});
window.addEventListener('pagehide', saveDraftText);

const typographyPanel = $('promptTypography');

function setPromptTypography(values, persist = false) {
  const preferences = {};
  for (const [id, property, fallback, unit] of typographyFields) {
    const input = $(id);
    const value = [...input.options].some((option) => option.value === values?.[id])
      ? values[id]
      : fallback;
    input.value = value;
    $('prompt').style.setProperty(property, value + unit);
    preferences[id] = value;
  }
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEYS.typography, JSON.stringify(preferences));
    } catch {}
  }
}

try {
  setPromptTypography(JSON.parse(localStorage.getItem(STORAGE_KEYS.typography) || 'null'));
} catch {}

for (const [id] of typographyFields) {
  $(id).addEventListener('change', () => {
    const values = Object.fromEntries(typographyFields.map(([field]) => [field, $(field).value]));
    setPromptTypography(values, true);
  });
}

$('resetPromptTypography').onclick = () => setPromptTypography(null, true);
document.addEventListener('click', (event) => {
  if (typographyPanel.open && !typographyPanel.contains(event.target)) typographyPanel.open = false;
});
typographyPanel.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && typographyPanel.open) {
    typographyPanel.open = false;
    typographyPanel.querySelector('summary').focus();
  }
});

/* ---------------- Multi-Profile API Configuration ---------------- */

function getProfile(id) {
  return profiles.find((p) => p.id === id) || profiles[0];
}

function getProfileKey(profileId) {
  return profileKeys.get(profileId) || '';
}

function syncLegacyStorage() {
  const activeProfile = getProfile(activeProfileId);
  const activeConfig = extractConfigOnly(activeProfile);
  const activeKey = getProfileKey(activeProfile.id);
  const activeRemember = Boolean(activeProfile.rememberKey && activeKey);
  try {
    localStorage.setItem(STORAGE_KEYS.config, JSON.stringify(activeConfig));
    if (activeRemember) localStorage.setItem(STORAGE_KEYS.apiKey, activeKey);
    else localStorage.removeItem(STORAGE_KEYS.apiKey);
  } catch {}
}

function persistProfiles() {
  const cleanProfiles = profiles.map((p) => ({
    id: p.id,
    name: p.name,
    ...extractConfigOnly(p),
    rememberKey: Boolean(p.rememberKey),
  }));
  localStorage.setItem(STORAGE_KEYS.profiles, JSON.stringify(cleanProfiles));
  localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);

  const persistedKeys = {};
  for (const p of cleanProfiles) {
    const k = profileKeys.get(p.id);
    if (p.rememberKey && k) persistedKeys[p.id] = k;
  }
  if (Object.keys(persistedKeys).length) {
    localStorage.setItem(STORAGE_KEYS.apiKeys, JSON.stringify(persistedKeys));
  } else {
    localStorage.removeItem(STORAGE_KEYS.apiKeys);
  }
  syncLegacyStorage();
}

function syncActiveProfileState() {
  const activeProfile = getProfile(activeProfileId);
  activeProfileId = activeProfile.id;
  config = extractConfigOnly(activeProfile);
  key = getProfileKey(activeProfile.id);
  rememberKey = Boolean(activeProfile.rememberKey && key);

  $('modelLabel').textContent = config.model;
  $('settingsOpen').classList.toggle('connected', Boolean(key));
  $('settingsButtonLabel').textContent =
    profiles.length > 1 ? `API · ${activeProfile.name}` : 'API 设置';
  renderQuickProfileSelect();
}

function renderQuickProfileSelect() {
  const select = $('quickProfileSelect');
  select.replaceChildren();
  for (const p of profiles) {
    const opt = element('option', '', p.name);
    opt.value = p.id;
    select.append(opt);
  }
  select.value = activeProfileId;
  select.hidden = profiles.length <= 1;
}

function renderProfileSelect() {
  const select = $('profileSelect');
  select.replaceChildren();
  for (const p of profiles) {
    const hasKey = Boolean(getProfileKey(p.id));
    const opt = element('option', '', `${p.name} · ${p.model}${hasKey ? '' : '（未填 Key）'}`);
    opt.value = p.id;
    select.append(opt);
  }
  select.value = editingProfileId;
  $('deleteProfile').disabled = profiles.length <= 1;
}

function loadProfileIntoForm(profileId) {
  const p = getProfile(profileId);
  editingProfileId = p.id;
  renderProfileSelect();
  $('profileName').value = p.name || '';
  for (const field of Object.keys(defaults)) {
    if ($(field)) {
      $(field).value = field === 'extra' ? JSON.stringify(p[field] || {}, null, 2) : p[field];
    }
  }
  const pKey = getProfileKey(p.id);
  $('apiKey').value = pKey;
  $('rememberKey').checked = Boolean(p.rememberKey && pKey);
  $('connectionResult').textContent = '';
}

function readConfig() {
  let storedProfiles = null;
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEYS.profiles) || 'null');
    if (Array.isArray(parsed) && parsed.length) storedProfiles = parsed;
  } catch {}

  let storedKeys = {};
  try {
    const parsedKeys = JSON.parse(localStorage.getItem(STORAGE_KEYS.apiKeys) || '{}');
    if (parsedKeys && typeof parsedKeys === 'object' && !Array.isArray(parsedKeys)) {
      storedKeys = parsedKeys;
    }
  } catch {}

  let legacyConfig = null;
  try {
    legacyConfig = JSON.parse(localStorage.getItem(STORAGE_KEYS.config) || 'null');
  } catch {}

  let legacyKey = '';
  try {
    legacyKey = localStorage.getItem(STORAGE_KEYS.apiKey) || '';
  } catch {}

  if (storedProfiles) {
    profiles = storedProfiles.map((raw, idx) => {
      const cfg = sanitizeConfigObject(raw);
      const id = typeof raw.id === 'string' && raw.id ? raw.id : `profile-${idx + 1}`;
      const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : defaultProfileName(cfg);
      return { id, name, ...cfg, rememberKey: Boolean(raw.rememberKey) };
    });
    for (const p of profiles) {
      if (typeof storedKeys[p.id] === 'string' && storedKeys[p.id]) {
        profileKeys.set(p.id, storedKeys[p.id]);
      }
    }
    try {
      activeProfileId = localStorage.getItem(STORAGE_KEYS.activeProfileId) || '';
    } catch {}
    if (!profiles.some((p) => p.id === activeProfileId)) activeProfileId = profiles[0].id;
    // Honor direct legacy localStorage overrides when tests write shiguang.config or delete shiguang.apiKey.
    if (legacyKey && !profileKeys.has(activeProfileId)) {
      profileKeys.set(activeProfileId, legacyKey);
      getProfile(activeProfileId).rememberKey = true;
    } else if (!legacyKey && getProfile(activeProfileId).rememberKey) {
      profileKeys.delete(activeProfileId);
      getProfile(activeProfileId).rememberKey = false;
    }
    if (legacyConfig && profiles.length === 1) {
      Object.assign(profiles[0], sanitizeConfigObject(legacyConfig));
    }
  } else {
    const cfg = sanitizeConfigObject(legacyConfig);
    const id = 'default';
    profiles = [{ id, name: defaultProfileName(cfg), ...cfg, rememberKey: Boolean(legacyKey) }];
    activeProfileId = id;
    if (legacyKey) profileKeys.set(id, legacyKey);
  }

  syncActiveProfileState();
}

function settingsConfig() {
  const result = {};
  for (const field of Object.keys(defaults)) {
    result[field] = $(field).value.trim();
  }
  result.timeout = Number(result.timeout);
  result.pollSeconds = Number(result.pollSeconds);
  result.extra = JSON.parse(result.extra || '{}');
  if (!result.extra || Array.isArray(result.extra) || typeof result.extra !== 'object') {
    throw new Error('额外参数必须是 JSON 对象。');
  }
  for (const p of [
    result.generationPath,
    result.editPath,
    result.taskPath,
    result.asyncGenerationPath,
    result.asyncEditPath,
  ]) {
    endpoint(result, p);
  }
  return result;
}

function openSettings(profileId = activeProfileId) {
  loadProfileIntoForm(profileId);
  $('settings').showModal();
}

$('settingsOpen').onclick = () => openSettings(activeProfileId);
document.querySelectorAll('[data-close]').forEach((b) => {
  b.onclick = () => $(b.dataset.close).close();
});

$('quickProfileSelect').onchange = (e) => {
  activeProfileId = e.target.value;
  try {
    localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);
  } catch {}
  syncActiveProfileState();
  syncLegacyStorage();
  renderGallery();
  resumeInterruptedTasks();
  toast(`已切换到配置：${getProfile(activeProfileId).name}`);
};

$('profileSelect').onchange = (e) => {
  loadProfileIntoForm(e.target.value);
};

$('addProfile').onclick = () => {
  const newId = `profile-${crypto.randomUUID().slice(0, 8)}`;
  const newProfile = {
    id: newId,
    name: `新配置 ${profiles.length + 1}`,
    ...defaults,
    extra: {},
    rememberKey: false,
  };
  profiles.push(newProfile);
  loadProfileIntoForm(newId);
  $('profileName').focus();
};

$('duplicateProfile').onclick = () => {
  const source = getProfile(editingProfileId);
  const newId = `profile-${crypto.randomUUID().slice(0, 8)}`;
  const copy = {
    ...structuredClone(source),
    id: newId,
    name: `${source.name} (副本)`,
  };
  const sourceKey = $('apiKey').value.trim() || getProfileKey(source.id);
  if (sourceKey) profileKeys.set(newId, sourceKey);
  profiles.push(copy);
  loadProfileIntoForm(newId);
};

$('deleteProfile').onclick = () => {
  if (profiles.length <= 1) return;
  const target = getProfile(editingProfileId);
  profiles = profiles.filter((p) => p.id !== target.id);
  profileKeys.delete(target.id);
  if (activeProfileId === target.id) activeProfileId = profiles[0].id;
  try {
    persistProfiles();
  } catch {}
  syncActiveProfileState();
  loadProfileIntoForm(activeProfileId);
  renderGallery();
  toast(`已删除配置：${target.name}`);
};

$('settingsForm').onsubmit = (e) => {
  e.preventDefault();
  try {
    const nextConfig = settingsConfig();
    const nextKey = $('apiKey').value.trim();
    const nextRemember = $('rememberKey').checked && Boolean(nextKey);
    const nextName = $('profileName').value.trim() || defaultProfileName(nextConfig);

    const target = getProfile(editingProfileId || activeProfileId);
    Object.assign(target, nextConfig, { name: nextName, rememberKey: nextRemember });

    if (nextKey) profileKeys.set(target.id, nextKey);
    else profileKeys.delete(target.id);

    activeProfileId = target.id;
    persistProfiles();
    syncActiveProfileState();

    $('rememberKey').checked = rememberKey;
    $('settings').close();
    renderGallery();
    resumeInterruptedTasks();
    toast(
      rememberKey
        ? `配置「${target.name}」已保存，刷新后会记住 API Key`
        : `配置「${target.name}」已保存，API Key 仅本次使用`
    );
  } catch (err) {
    toast(
      ['QuotaExceededError', 'SecurityError'].includes(err.name)
        ? '浏览器不允许保存设置，请检查存储权限或退出无痕模式。'
        : err.message
    );
  }
};

$('testConnection').onclick = async () => {
  try {
    const c = settingsConfig();
    $('connectionResult').textContent = '正在检查接口连接…';
    const signal = AbortSignal.timeout(30000);
    const path = await resolveSubmissionPath(c, false, signal);
    const r = await fetch(endpoint(c, path), {
      method: 'POST',
      credentials: 'omit',
      headers: {
        Authorization: 'Bearer cors-check-invalid-key',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ model: '__shiguang_connection_check__', prompt: '', n: 0 }),
      signal,
    });
    $('connectionResult').textContent = [401, 403].includes(r.status)
      ? `接口可访问（HTTP ${r.status}）；本次将使用 ${path.endsWith('/async') ? '任务模式' : '直接等待结果'}。未使用真实密钥，不验证余额或模型。`
      : [404, 405].includes(r.status)
        ? '接口路径不存在，请选择自动连接或核对服务商的接口路径。'
        : `接口响应 HTTP ${r.status}。此检查不验证模型和余额。`;
  } catch (err) {
    $('connectionResult').textContent = `未能完成接口检查：${err.message}`;
  }
};

/* ---------------- IndexedDB v2 with Reference Blob Deduplication ---------------- */

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('shiguang-studio', 2);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains('batches')) {
        database.createObjectStore('batches', { keyPath: 'id' });
      }
      if (!database.objectStoreNames.contains('blobs')) {
        database.createObjectStore('blobs', { keyPath: 'hash' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function computeBlobHash(blob) {
  if (blobHashCache.has(blob)) return blobHashCache.get(blob);
  if (!globalThis.crypto?.subtle) return null;
  try {
    const buffer = await blob.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    blobHashCache.set(blob, hex);
    return hex;
  } catch {
    return null;
  }
}

async function prepareStoredBatch(batch) {
  const newBlobs = [];
  const storedRefs = [];
  for (const ref of batch.refs || []) {
    if (ref?.blob instanceof Blob) {
      const hash = ref.blobHash || (await computeBlobHash(ref.blob));
      if (hash) {
        ref.blobHash = hash;
        newBlobs.push({ hash, blob: ref.blob });
        storedRefs.push({ name: ref.name, role: ref.role, blobHash: hash });
        continue;
      }
    }
    storedRefs.push(ref);
  }
  return {
    record: { ...batch, refs: storedRefs },
    blobs: newBlobs,
  };
}

async function storeBatch(batch) {
  if (!db) return;
  try {
    const { record, blobs } = await prepareStoredBatch(batch);
    const storeNames = db.objectStoreNames.contains('blobs') ? ['batches', 'blobs'] : ['batches'];
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, 'readwrite');
      if (storeNames.includes('blobs')) {
        const blobStore = tx.objectStore('blobs');
        for (const entry of blobs) {
          blobStore.put(entry);
        }
      }
      tx.objectStore('batches').put(record);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
    refreshStorageInfo();
  } catch {
    toast('浏览器存储空间不足，请立即下载图片；当前页面仍可使用。');
  }
}

async function pruneUnusedBlobs() {
  if (!db || !db.objectStoreNames.contains('blobs')) return;
  try {
    const activeHashes = new Set();
    for (const batch of batches) {
      for (const ref of batch.refs || []) {
        if (ref.blobHash) activeHashes.add(ref.blobHash);
      }
    }
    await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readwrite');
      const store = tx.objectStore('blobs');
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        for (const hash of keysReq.result || []) {
          if (!activeHashes.has(hash)) store.delete(hash);
        }
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

async function loadBatches() {
  db = await openDB();
  batches = await new Promise((resolve, reject) => {
    const req = db.transaction('batches').objectStore('batches').getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  if (db.objectStoreNames.contains('blobs')) {
    const neededHashes = new Set();
    for (const batch of batches) {
      for (const ref of batch.refs || []) {
        if (!ref.blob && ref.blobHash) neededHashes.add(ref.blobHash);
      }
    }
    if (neededHashes.size) {
      const blobMap = new Map();
      await new Promise((resolve) => {
        const tx = db.transaction('blobs');
        const store = tx.objectStore('blobs');
        for (const hash of neededHashes) {
          const getReq = store.get(hash);
          getReq.onsuccess = () => {
            if (getReq.result?.blob) blobMap.set(hash, getReq.result.blob);
          };
        }
        tx.oncomplete = resolve;
        tx.onerror = resolve;
      });
      for (const batch of batches) {
        for (const ref of batch.refs || []) {
          if (!ref.blob && ref.blobHash && blobMap.has(ref.blobHash)) {
            ref.blob = blobMap.get(ref.blobHash);
            blobHashCache.set(ref.blob, ref.blobHash);
          }
        }
      }
    }
  }

  batches.sort((a, b) => b.created - a.created);
  for (const batch of batches) {
    for (const item of batch.items) {
      if (['queued', 'running'].includes(item.status)) {
        const wasRunning = item.status === 'running';
        item.status = item.recovery ? 'recoverable' : wasRunning ? 'unknown' : 'stopped';
        item.stage = wasRunning && !item.recovery ? 'submission' : item.stage;
        item.error = item.recovery
          ? '上次等待已中断，已有任务信息已保存，可以继续获取。'
          : wasRunning
            ? '上次连接已中断，网页未收到结果。请先查服务商后台，避免重复生成。'
            : '上次未完成提交；确认后可手动生成。';
        if (item.recovery && Date.now() - batch.created < 86400000) {
          interruptedToResume.push({ batch, id: item.id });
        }
      } else if (item.stage === 'submission' && !item.recovery && ['error', 'unknown'].includes(item.status)) {
        // Older records may put the HTTP status in the message rather than its own field.
        const httpStatus =
          item.httpStatus || Number(item.error?.match(/\bHTTP\s+([45]\d{2})\b/i)?.[1]) || null;
        if (httpStatus) item.httpStatus = httpStatus;
        if (isRejectedRequest(httpStatus)) item.status = 'error';
        else if (
          httpStatus ||
          /无法读取接口响应|未能收到完整接口响应|等待接口响应超时|网络连接中断/.test(item.error || '')
        ) {
          item.status = 'unknown';
        }
      }
    }
  }
  refreshStorageInfo();
}

async function refreshStorageInfo() {
  const el = $('storageInfo');
  if (!el || !navigator.storage?.estimate) return;
  try {
    const { usage } = await navigator.storage.estimate();
    if (typeof usage === 'number' && usage > 0) {
      const mb = (usage / (1024 * 1024)).toFixed(1);
      el.textContent = `本地缓存 ${mb} MB · `;
    }
  } catch {}
}

/* ---------------- Wake Lock & Resume ---------------- */

async function acquireWakeLock() {
  if (!navigator.wakeLock?.request || wakeLock) return;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    wakeLock.addEventListener('release', () => {
      wakeLock = null;
    });
  } catch {
    wakeLock = null;
  }
}

async function releaseWakeLock() {
  if (!wakeLock) return;
  try {
    await wakeLock.release();
  } catch {}
  wakeLock = null;
}

async function resumeInterruptedTasks() {
  if (active || submitting || deleting) return;
  const pending = interruptedToResume;
  interruptedToResume = [];
  for (const batch of [...new Set(pending.map((x) => x.batch))]) {
    const items = pending
      .filter((x) => x.batch === batch)
      .map((x) => batch.items.find((i) => i.id === x.id))
      .filter((i) => i?.recovery);
    if (!items.length) continue;

    // Only auto-resume items whose required key is available.
    const runnableIds = [];
    for (const item of items) {
      const targetKey = (item.usedProfileId && getProfileKey(item.usedProfileId)) || key;
      if (item.recovery.taskId && !item.recovery.ref && !targetKey) {
        interruptedToResume.push({ batch, id: item.id });
      } else {
        runnableIds.push(item.id);
      }
    }
    if (!runnableIds.length) continue;
    if (active || submitting || deleting) {
      for (const id of runnableIds) interruptedToResume.push({ batch, id });
      continue;
    }
    const firstItem = batch.items.find((i) => i.id === runnableIds[0]);
    const resumeOpts = firstItem?.overrideConfig
      ? {
          overrideConfig: firstItem.overrideConfig,
          overrideKey: (firstItem.usedProfileId && getProfileKey(firstItem.usedProfileId)) || key,
          overrideProfileId: firstItem.usedProfileId,
          overrideProfileName: firstItem.usedProfileName,
        }
      : null;
    await runBatch(batch, runnableIds, resumeOpts);
  }
}

/* ---------------- References ---------------- */

function renderRefs() {
  $('references').replaceChildren();
  refs.forEach((ref, i) => {
    const card = element('div', 'reference');
    const img = element('img');
    img.src = urlFor(ref.blob);
    img.alt = `参考图 ${i + 1}：${ref.name}`;
    img.onclick = () => showPreview({ blob: ref.blob, name: ref.name });
    card.append(img, element('span', 'index', i + 1));

    // Keep delete button as the first <button> inside .reference for existing test selectors.
    const del = element('button', 'ref-delete', '×');
    del.type = 'button';
    del.title = '删除参考图片';
    del.onclick = () => {
      refs.splice(i, 1);
      renderRefs();
    };

    const role = element('select');
    role.setAttribute('aria-label', `参考图 ${i + 1} 的角色`);
    for (const [v, t] of [
      ['free', '自由参考'],
      ['subject', '主体外观'],
      ['background', '背景'],
      ['style', '风格'],
    ]) {
      const opt = element('option', '', t);
      opt.value = v;
      role.append(opt);
    }
    role.value = ref.role;
    role.onchange = () => {
      if (role.value === 'background') {
        for (const r of refs) if (r !== ref && r.role === 'background') r.role = 'free';
      }
      ref.role = role.value;
      renderRefs();
    };

    card.append(del, role);

    if (refs.length > 1) {
      const orderBar = element('div', 'ref-order');
      const moveLeft = element('button', 'ref-move', '←');
      moveLeft.type = 'button';
      moveLeft.title = '左移顺序';
      moveLeft.disabled = i === 0;
      moveLeft.onclick = () => {
        [refs[i - 1], refs[i]] = [refs[i], refs[i - 1]];
        renderRefs();
      };
      const moveRight = element('button', 'ref-move', '→');
      moveRight.type = 'button';
      moveRight.title = '右移顺序';
      moveRight.disabled = i === refs.length - 1;
      moveRight.onclick = () => {
        [refs[i], refs[i + 1]] = [refs[i + 1], refs[i]];
        renderRefs();
      };
      orderBar.append(moveLeft, moveRight);
      card.append(orderBar);
    }

    $('references').append(card);
  });

  $('mode').hidden = !refs.length;
  $('mode').textContent = refs.length ? `图生图 · ${refs.length} 张` : '';
  $('refHint').hidden = !refs.length;
  saveDraftReferences();
}

async function addFiles(files) {
  for (const f of files) {
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) {
      toast('支持 PNG、JPG 和 WebP 图片');
      continue;
    }
    if (refs.length >= 16) {
      toast('本页面每次最多添加 16 张参考图');
      break;
    }
    if (f.size > 30 * 1024 * 1024) {
      toast('单张参考图片请控制在 30 MB 内');
      continue;
    }
    try {
      const bmp = await createImageBitmap(f);
      bmp.close();
      refs.push({ name: f.name || 'pasted.png', blob: f, role: 'free' });
    } catch {
      toast('这张图片无法读取');
    }
  }
  renderRefs();
}

async function compressReferenceIfNeeded(ref) {
  const maxDim = 2048;
  const maxBytes = 2 * 1024 * 1024;
  let bitmap;
  try {
    bitmap = await createImageBitmap(ref.blob);
    const largest = Math.max(bitmap.width, bitmap.height);
    if (largest <= maxDim && ref.blob.size <= maxBytes) {
      return ref;
    }
    const scale = largest > maxDim ? maxDim / largest : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
    const outType = ref.blob.type === 'image/png' && ref.blob.size < 4 * 1024 * 1024 ? 'image/png' : 'image/jpeg';
    const compressed = await new Promise((resolve) => canvas.toBlob(resolve, outType, 0.9));
    if (!compressed || compressed.size >= ref.blob.size) return ref;
    const ext = outType === 'image/png' ? 'png' : 'jpg';
    const baseName = ref.name.replace(/\.[^.]+$/, '');
    return { ...ref, blob: compressed, name: `${baseName}.${ext}` };
  } catch {
    return ref;
  } finally {
    bitmap?.close();
  }
}

$('fileInput').onchange = async (e) => {
  await addFiles([...e.target.files]);
  e.target.value = '';
};
$('dropzone').onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    $('fileInput').click();
  }
};
for (const type of ['dragover', 'dragenter']) {
  $('dropzone').addEventListener(type, (e) => {
    e.preventDefault();
    $('dropzone').classList.add('dragover');
  });
}
$('dropzone').ondragleave = () => $('dropzone').classList.remove('dragover');
$('dropzone').ondrop = (e) => {
  e.preventDefault();
  $('dropzone').classList.remove('dragover');
  addFiles([...e.dataTransfer.files]);
};
document.addEventListener('paste', (e) => {
  if ($('settings').open || $('recoverResult').open) return;
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});
document.addEventListener('dragover', (e) => {
  if (e.dataTransfer.types.includes('Files')) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  if (e.dataTransfer.files.length) e.preventDefault();
});

$('compressRefs').onchange = () => {
  try {
    localStorage.setItem(STORAGE_KEYS.compressRefs, $('compressRefs').checked ? '1' : '0');
  } catch {}
};

/* ---------------- Composer Controls ---------------- */

function updatePrompt() {
  $('promptCount').textContent = `${$('prompt').value.length} 字`;
}
$('prompt').oninput = () => {
  updatePrompt();
  saveDraftText();
};
$('count').oninput = () => {
  $('countBadge').textContent = `${$('count').value} 张`;
  saveDraftText();
};
$('ratios').onclick = (e) => {
  const b = e.target.closest('[data-size]');
  if (b) {
    $('size').value = b.dataset.size;
    markRatio();
    saveDraftText();
  }
};
function markRatio() {
  const clean = normalizeSize($('size').value);
  document.querySelectorAll('[data-size]').forEach((b) => {
    const selectedBtn = b.dataset.size === clean;
    b.classList.toggle('selected', selectedBtn);
    b.setAttribute('aria-pressed', String(selectedBtn));
  });
}
$('size').oninput = () => {
  markRatio();
  saveDraftText();
};
$('size').onblur = () => {
  const clean = normalizeSize($('size').value);
  if (clean !== $('size').value) {
    $('size').value = clean;
    markRatio();
    saveDraftText();
  }
};
$('quality').onchange = saveDraftText;
$('concurrency').oninput = saveDraftText;

document.querySelectorAll('[data-idea]').forEach((b) => {
  b.onclick = () => {
    $('prompt').value = b.dataset.idea;
    updatePrompt();
    saveDraftText();
    $('prompt').focus();
  };
});

document.addEventListener('keydown', (e) => {
  if (
    (e.ctrlKey || e.metaKey) &&
    e.key === 'Enter' &&
    !document.querySelector('dialog[open]') &&
    !typographyPanel.open &&
    !active
  ) {
    $('createForm').requestSubmit();
  }
  if ($('preview').open && !$('promptHistory').open) {
    if (e.key === 'ArrowLeft') movePreview(-1);
    if (e.key === 'ArrowRight') movePreview(1);
  }
});

function effectivePrompt(prompt, inputs) {
  const notes = [];
  inputs.forEach((ref, i) => {
    if (ref.role === 'background') {
      notes.push(`第 ${i + 1} 张为唯一背景参考，保持房间、家具布局、透视和光线；其他图片的背景不要混入。`);
    }
    if (ref.role === 'subject') {
      notes.push(`第 ${i + 1} 张仅用于主体外观与身份细节参考。`);
    }
    if (ref.role === 'style') {
      notes.push(`第 ${i + 1} 张仅用于风格参考。`);
    }
  });
  return prompt + (notes.length ? `\n\n参考图片分工：\n${notes.join('\n')}` : '');
}

/* ---------------- Generation & Batch Runner ---------------- */

$('createForm').onsubmit = async (e) => {
  e.preventDefault();
  if (active || submitting || deleting) return;
  if (!key) {
    toast('先填写 API Key，就可以开始创作');
    openSettings(activeProfileId);
    return;
  }
  const prompt = $('prompt').value.trim();
  if (!prompt) return;

  const cleanSize = normalizeSize($('size').value);
  $('size').value = cleanSize;
  markRatio();
  saveDraftText();

  submitting = true;
  $('generate').disabled = true;

  const count = Number($('count').value);
  const activeProfile = getProfile(activeProfileId);
  const batch = {
    id: crypto.randomUUID(),
    created: Date.now(),
    prompt,
    refs: refs.map((r) => ({ ...r })),
    config: structuredClone(config),
    profileId: activeProfile.id,
    profileName: activeProfile.name,
    size: cleanSize,
    quality: $('quality').value,
    concurrency: Number($('concurrency').value),
    items: Array.from({ length: count }, (_, i) => ({
      id: crypto.randomUUID(),
      number: i + 1,
      status: 'queued',
    })),
  };
  batch.effectivePrompt = effectivePrompt(prompt, batch.refs);
  batches.unshift(batch);
  selected = batch.id;
  await storeBatch(batch);
  submitting = false;
  runBatch(batch);
};

async function runBatch(batch, onlyIds = null, override = null) {
  if (active || submitting || deleting) return;
  const controller = new AbortController();
  active = { batch, controller };

  const effectiveConfig = override?.overrideConfig || batch.config;
  const effectiveKey = override?.overrideKey !== undefined ? override.overrideKey : key;
  const effectiveProfileId = override?.overrideProfileId || batch.profileId || '';
  const effectiveProfileName = override?.overrideProfileName || batch.profileName || '';

  const queue = batch.items.filter((i) => (onlyIds ? onlyIds.includes(i.id) : i.status === 'queued'));
  queue.forEach((i) => {
    i.status = 'queued';
    i.error = '';
    if (override?.overrideConfig) {
      i.overrideConfig = structuredClone(override.overrideConfig);
      i.usedModel = override.overrideConfig.model;
      i.usedProfileId = effectiveProfileId;
      i.usedProfileName = effectiveProfileName;
    }
  });

  if (onlyIds && queue.every((i) => document.querySelector(`.image-card[data-item-id="${CSS.escape(i.id)}"]`))) {
    renderChrome();
    for (const i of queue) refreshCard(batch, i);
  } else {
    render();
  }
  acquireWakeLock();

  let uploadRefs = batch.refs;
  if ($('compressRefs').checked && batch.refs?.length && !queue.every((i) => i.recovery)) {
    uploadRefs = await Promise.all(batch.refs.map(compressReferenceIfNeeded));
  }

  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length && !controller.signal.aborted) {
      const item = queue[cursor++];
      item.status = 'running';
      item.startedAt = Date.now();
      await storeBatch(batch);
      refreshCard(batch, item);

      const itemConfig = item.overrideConfig || effectiveConfig;
      const itemKey =
        override?.overrideKey !== undefined
          ? override.overrideKey
          : (item.usedProfileId && getProfileKey(item.usedProfileId)) || effectiveKey;

      try {
        const result = await generateImage({
          config: itemConfig,
          key: itemKey,
          prompt: batch.effectivePrompt,
          refs: uploadRefs,
          size: batch.size,
          quality: batch.quality,
          signal: controller.signal,
          resume: item.recovery || null,
          onCheckpoint: async (checkpoint) => {
            item.recovery = checkpoint;
            await storeBatch(batch);
          },
          onStatus: (s) => {
            item.label = s;
            patchCardStatus(item, s);
          },
        });
        Object.assign(item, result, {
          status: 'done',
          name: `shiguang_${new Date(batch.created).toISOString().replace(/[:.]/g, '-')}_${String(item.number).padStart(2, '0')}.${
            result.blob.type === 'image/jpeg' ? 'jpg' : result.blob.type === 'image/webp' ? 'webp' : 'png'
          }`,
        });
        delete item.recovery;
        delete item.stage;
        delete item.diagnostic;
        delete item.httpStatus;
        delete item.retryProfileId;
        if (directory) await saveToDirectory(item).catch((err) => toast(err.message));
      } catch (err) {
        if (err.outcome === 'failed' && err.stage === 'task') delete item.recovery;
        item.status = item.recovery
          ? 'recoverable'
          : err.outcome === 'failed'
            ? 'error'
            : err.stage === 'submission' || controller.signal.aborted
              ? 'unknown'
              : 'error';
        item.stage = err.stage || 'submission';
        item.diagnostic = err.diagnostic || null;
        item.httpStatus = err.httpStatus || null;
        const message = String(err.message);
        item.error = itemKey ? message.split(itemKey).join('[hidden]') : message;
      }

      await storeBatch(batch);
      refreshCard(batch, item);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(batch.concurrency, queue.length) }, worker));
  } finally {
    for (const i of queue) {
      if (i.status === 'queued') i.status = i.recovery ? 'recoverable' : 'stopped';
    }
    active = null;
    await releaseWakeLock();
    await storeBatch(batch);
    renderChrome();
    for (const i of queue) refreshCard(batch, i);
    const good = batch.items.filter((i) => i.status === 'done').length;
    toast(`本组已收到 ${good}/${batch.items.length} 张；其余状态见图片卡片`);
  }
}

$('stop').onclick = () => {
  if (active) {
    active.controller.abort();
    toast('已停止等待和后续提交；已提交任务可能仍在服务端生成并计费。');
  }
};

/* ---------------- Deletion ---------------- */

function currentBatch() {
  return batches.find((b) => b.id === selected);
}

function matchingBatches() {
  const q = searchQuery.trim().toLowerCase();
  const baseList = selected ? batches.filter((b) => b.id === selected) : batches;
  if (!q) return baseList;
  return baseList.filter((b) => {
    if ((b.prompt || '').toLowerCase().includes(q)) return true;
    if ((b.config?.model || '').toLowerCase().includes(q)) return true;
    if ((b.profileName || '').toLowerCase().includes(q)) return true;
    return b.items.some(
      (i) =>
        (i.usedModel || '').toLowerCase().includes(q) ||
        (i.usedProfileName || '').toLowerCase().includes(q)
    );
  });
}

function visibleItems() {
  return matchingBatches().flatMap((b) => b.items.map((i) => ({ batch: b, item: i })));
}

async function deleteResult(batch, item) {
  if (active?.batch === batch || submitting || deleting || !batch.items.includes(item)) return;
  if (item.blob && !confirm('删除这张图片及其在此浏览器中的历史记录？')) return;
  deleting = true;
  render();
  try {
    if (db) {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('batches', 'readwrite');
        const store = transaction.objectStore('batches');
        const request = store.get(batch.id);
        request.onsuccess = () => {
          if (!request.result) return;
          const stored = request.result;
          stored.items = stored.items.filter((entry) => entry.id !== item.id);
          if (stored.items.length) store.put(stored);
          else store.delete(batch.id);
        };
        transaction.oncomplete = resolve;
        transaction.onabort = () => reject(transaction.error);
      });
    }
    batch.items = batch.items.filter((entry) => entry.id !== item.id);
    interruptedToResume = interruptedToResume.filter(
      (entry) => entry.batch !== batch || entry.id !== item.id
    );
    if (!batch.items.length) {
      batches = batches.filter((entry) => entry !== batch);
      if (selected === batch.id) selected = '';
    }
    if (previewItem === item) {
      previewItem = null;
      $('previewImage').removeAttribute('src');
    }
    if (recoveryTarget?.item === item) recoveryTarget = null;
    const blob = item.blob;
    if (
      blob &&
      urls.has(blob) &&
      !refs.some((ref) => ref.blob === blob) &&
      !batches.some(
        (entry) =>
          entry.refs?.some((ref) => ref.blob === blob) ||
          entry.items.some((result) => result.blob === blob)
      )
    ) {
      URL.revokeObjectURL(urls.get(blob));
      urls.delete(blob);
    }
    await pruneUnusedBlobs();
    refreshStorageInfo();
    toast(item.blob ? '已删除图片' : '已删除卡片');
  } catch {
    toast('删除未完成，请稍后重试。');
  } finally {
    deleting = false;
    render();
    resumeInterruptedTasks();
  }
}

async function deleteBatch(batch) {
  if (!batch || active?.batch === batch || submitting || deleting) return;
  if (!confirm(`删除这一整组（共 ${batch.items.length} 张）及其在此浏览器中的历史记录？`)) return;
  deleting = true;
  render();
  try {
    if (db) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('batches', 'readwrite');
        tx.objectStore('batches').delete(batch.id);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
    batches = batches.filter((b) => b.id !== batch.id);
    interruptedToResume = interruptedToResume.filter((entry) => entry.batch !== batch);
    if (selected === batch.id) selected = '';
    if (previewItem && batch.items.includes(previewItem)) {
      previewItem = null;
      $('previewImage').removeAttribute('src');
    }
    if (recoveryTarget && recoveryTarget.batch === batch) recoveryTarget = null;
    for (const item of batch.items) {
      const blob = item.blob;
      if (
        blob &&
        urls.has(blob) &&
        !refs.some((ref) => ref.blob === blob) &&
        !batches.some(
          (entry) =>
            entry.refs?.some((ref) => ref.blob === blob) ||
            entry.items.some((result) => result.blob === blob)
        )
      ) {
        URL.revokeObjectURL(urls.get(blob));
        urls.delete(blob);
      }
    }
    await pruneUnusedBlobs();
    refreshStorageInfo();
    toast('已删除本组创作记录');
  } catch {
    toast('删除未完成，请稍后重试。');
  } finally {
    deleting = false;
    render();
    resumeInterruptedTasks();
  }
}

/* ---------------- Gallery Rendering & Partial Updates ---------------- */

function renderChrome() {
  const previous = selected;
  $('batchSelect').replaceChildren();
  const all = element('option', '', '所有创作');
  all.value = '';
  $('batchSelect').append(all);
  for (const b of batches) {
    const opt = element(
      'option',
      '',
      `${new Date(b.created).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })} · ${b.prompt.slice(0, 18)} · ${b.items.length} 张`
    );
    opt.value = b.id;
    $('batchSelect').append(opt);
  }
  $('batchSelect').value = previous;
  $('generate').disabled = Boolean(active || submitting || deleting);
  $('stop').hidden = !active;
  const curr = currentBatch();
  $('reuse').disabled = !curr;
  $('deleteBatch').hidden = !curr;
  $('deleteBatch').disabled = Boolean(!curr || active?.batch === curr || submitting || deleting);
  $('exportAll').disabled = !visibleItems().some((e) => e.item.blob);

  const doneCount = batches.reduce(
    (sum, b) => sum + b.items.filter((i) => i.status === 'done').length,
    0
  );
  $('mobileGalleryCount').hidden = doneCount === 0;
  $('mobileGalleryCount').textContent = String(doneCount);
}

function render() {
  renderChrome();
  renderGallery();
}

function renderPendingResult(item) {
  const content = element('div', 'pending-content');
  if (item.status === 'running') content.append(element('div', 'spinner'));
  const titleText = (item.status === 'running' && item.label) || states[item.status];
  content.append(element('div', 'pending-status-title', titleText));
  if (item.error) content.append(element('p', 'helper', item.error));
  if (item.status === 'unknown' && !/查(?:看)?(?:服务商)?后台/.test(item.error || '')) {
    content.append(element('p', 'helper', '请先查看服务商后台，确认这张图是否已经生成。'));
  }
  if (item.diagnostic) {
    const { elapsedMs, phase, online, hidden, httpStatus } = item.diagnostic;
    const parts = [
      `等待 ${Math.round(elapsedMs / 1000)} 秒`,
      phase === 'response-body' ? '已收响应头，响应体中断' : '未收到响应头',
      online ? '浏览器报告在线' : '浏览器报告离线',
    ];
    if (hidden) parts.push('页面在后台');
    if (httpStatus) parts.push(`HTTP ${httpStatus}`);
    const details = element('details', 'diagnostic');
    details.append(element('summary', '', '连接详情'), element('p', 'helper', parts.join('；')));
    content.append(details);
  }
  return content;
}

function resolveBatchDefaultProfileId(batch) {
  if (batch.profileId && profiles.some((p) => p.id === batch.profileId)) {
    return batch.profileId;
  }
  const matched = profiles.find(
    (p) => p.baseUrl === batch.config?.baseUrl && p.model === batch.config?.model
  );
  return matched ? matched.id : '__batch__';
}

function renderResultActions(buttons, batch, item) {
  const appendButton = (label, action, extraClass = '') => {
    const button = element('button', extraClass, label);
    button.disabled = Boolean(active || submitting || deleting);
    button.onclick = action;
    buttons.append(button);
    return button;
  };

  if (item.recovery) {
    let imageURL;
    let sameOrigin = false;
    const targetConfig = item.overrideConfig || batch.config;
    if (item.recovery.ref) {
      try {
        imageURL = new URL(item.recovery.ref, targetConfig.baseUrl);
        sameOrigin = imageURL.origin === new URL(targetConfig.baseUrl).origin;
      } catch {}
    }
    appendButton('重新获取图片', () => {
      const targetKey = (item.usedProfileId && getProfileKey(item.usedProfileId)) || key;
      const needsTaskKey = item.recovery.taskId && !item.recovery.ref;
      const needsImageKey = sameOrigin && [401, 403].includes(item.httpStatus);
      if (!targetKey && (needsTaskKey || needsImageKey)) {
        openSettings(item.usedProfileId || activeProfileId);
        return;
      }
      runBatch(
        batch,
        [item.id],
        item.overrideConfig
          ? {
              overrideConfig: item.overrideConfig,
              overrideKey: targetKey,
              overrideProfileId: item.usedProfileId,
              overrideProfileName: item.usedProfileName,
            }
          : null
      );
    });
    if (imageURL && ['https:', 'http:'].includes(imageURL.protocol)) {
      const link = element('a', 'text-button', '打开原图链接');
      link.href = imageURL.href;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      buttons.append(link);
    }
    return;
  }

  const isAuthOrRouteError =
    item.status === 'error' &&
    item.stage === 'submission' &&
    [401, 403, 404, 405].includes(item.httpStatus);

  const defaultSourceId = resolveBatchDefaultProfileId(batch);
  const selectedId =
    item.retryProfileId &&
    (item.retryProfileId === '__batch__' || profiles.some((p) => p.id === item.retryProfileId))
      ? item.retryProfileId
      : defaultSourceId;

  const isSwitched = (targetId) => targetId !== defaultSourceId;

  const controls = element('div', 'card-retry-controls');
  const select = element('select', 'card-profile-select');
  select.setAttribute('aria-label', '选择重试使用的 API 配置');
  select.disabled = Boolean(active || submitting || deleting);

  if (defaultSourceId === '__batch__') {
    const origOpt = element('option', '', `原批次 · ${batch.config?.model || defaults.model}`);
    origOpt.value = '__batch__';
    select.append(origOpt);
  }
  for (const p of profiles) {
    const hasKey = Boolean(getProfileKey(p.id));
    const opt = element('option', '', `${p.name} · ${p.model}${hasKey ? '' : '（未填 Key）'}`);
    opt.value = p.id;
    select.append(opt);
  }
  select.value = selectedId;

  const unknown = item.status === 'unknown';
  const sameSourceLabel = isAuthOrRouteError
    ? '检查设置'
    : unknown
      ? '重新生成（可能扣费）'
      : item.status === 'error' && item.stage !== 'preflight'
        ? '重新生成'
        : '重试此张';

  const actionButton = element(
    'button',
    'card-retry-btn',
    isSwitched(selectedId) ? '换源重试' : sameSourceLabel
  );
  actionButton.disabled = Boolean(active || submitting || deleting);

  select.onchange = () => {
    item.retryProfileId = select.value;
    actionButton.textContent = isSwitched(select.value) ? '换源重试' : sameSourceLabel;
  };

  actionButton.onclick = () => {
    const targetId = select.value;
    const switched = isSwitched(targetId);

    if (isAuthOrRouteError && !switched) {
      openSettings(targetId === '__batch__' ? activeProfileId : targetId);
      return;
    }

    let targetConfig;
    let targetKey;
    let targetProfileId = '';
    let targetProfileName = '';

    if (targetId === '__batch__') {
      targetConfig = batch.config;
      targetKey = key;
      targetProfileName = batch.profileName || '';
    } else {
      const p = getProfile(targetId);
      targetConfig = extractConfigOnly(p);
      targetKey = getProfileKey(p.id);
      targetProfileId = p.id;
      targetProfileName = p.name;
    }

    if (!targetKey) {
      toast(`请先为配置「${targetProfileName || '当前配置'}」填写 API Key`);
      openSettings(targetProfileId || activeProfileId);
      return;
    }

    if (unknown) {
      const msg = switched
        ? `将使用配置「${targetProfileName} · ${targetConfig.model}」重新生成这张图片（不会影响原服务商记录），确认继续吗？`
        : '请先核对服务商后台。重新提交会发起新的生图请求，可能再次扣费。仍要重新生成吗？';
      if (!confirm(msg)) return;
    }

    runBatch(
      batch,
      [item.id],
      switched || targetId !== defaultSourceId || targetId !== batch.profileId
        ? {
            overrideConfig: targetConfig,
            overrideKey: targetKey,
            overrideProfileId: targetProfileId,
            overrideProfileName: targetProfileName,
          }
        : {
            overrideConfig: targetConfig,
            overrideKey: targetKey,
            overrideProfileId: targetProfileId,
            overrideProfileName: targetProfileName,
          }
    );
  };

  // Only show the profile dropdown immediately if multiple profiles exist OR user already switched,
  // OR always show it cleanly on failed/stopped/unknown cards!
  // Check verify-async: for 401/404 when single profile exists, showing select + "检查设置" preserves exact button match!
  controls.append(select, actionButton);
  buttons.append(controls);

  if (unknown) {
    const more = element('details', 'result-more');
    const importButton = element('button', '', '导入后台结果');
    importButton.disabled = Boolean(active || submitting || deleting);
    importButton.onclick = () => {
      recoveryTarget = { batch, item };
      $('recoveryInput').value = '';
      $('recoverResult').showModal();
    };
    more.append(element('summary', '', '更多'), importButton);
    buttons.append(more);
  }
}

function buildCardElement(batch, item, isFlat = false) {
  const card = element('article', item.blob ? 'image-card has-image' : 'image-card');
  card.dataset.batchId = batch.id;
  card.dataset.itemId = item.id;

  const wrap = element('div', item.blob ? 'image-wrap' : 'image-wrap pending-wrap');
  if (item.blob && item.width && item.height) {
    wrap.style.setProperty('--card-ratio', `${item.width} / ${item.height}`);
  } else {
    wrap.style.setProperty('--card-ratio', parseAspectRatio(batch.size).ratio);
  }

  const numStr = String(item.number).padStart(2, '0');
  const badgeText = isFlat
    ? `${new Date(batch.created).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })} · ${numStr}`
    : numStr;
  wrap.append(element('span', 'number', badgeText));

  const deleteButton = element('button', 'card-delete', '×');
  deleteButton.type = 'button';
  const batchRunning = active?.batch === batch;
  deleteButton.disabled = batchRunning || submitting || deleting;
  deleteButton.title = batchRunning ? '本组任务结束后可删除' : item.blob ? '删除图片' : '删除卡片';
  deleteButton.setAttribute('aria-label', item.blob ? '删除图片' : '删除卡片');
  deleteButton.onclick = () => deleteResult(batch, item);
  wrap.append(deleteButton);

  if (item.blob) {
    const img = element('img');
    img.src = urlFor(item.blob);
    img.alt = `生成结果 ${item.number}`;
    img.loading = 'lazy';
    img.draggable = true;
    img.onclick = () => showPreview(item, batch);
    img.ondragstart = (e) => {
      e.dataTransfer.setData('DownloadURL', `${item.blob.type}:${item.name}:${urlFor(item.blob)}`);
      e.dataTransfer.setData('text/uri-list', urlFor(item.blob));
    };
    wrap.append(img);
  } else {
    wrap.append(renderPendingResult(item));
  }

  const bottom = element('div', 'card-bottom');
  const meta = element('div', 'card-meta');
  const displayModel = item.usedModel || batch.config?.model || defaults.model;
  meta.append(element('span', '', item.blob ? `${item.width} × ${item.height}` : displayModel));
  if (item.blob) {
    const modelTag = element('span', 'card-model-tag', displayModel);
    modelTag.title = item.usedProfileName ? `${item.usedProfileName} · ${displayModel}` : displayModel;
    meta.append(modelTag);
  }
  bottom.append(meta);

  const buttons = element('div', 'card-actions');
  const promptButton = element('button', '', '提示词');
  promptButton.onclick = () => showPrompt(batch);
  buttons.append(promptButton);

  if (item.blob) {
    for (const [label, action] of [
      ['放大', () => showPreview(item, batch)],
      ['复制', () => copyImage(item)],
      ['下载', () => download(item)],
    ]) {
      const button = element('button', '', label);
      button.onclick = action;
      buttons.append(button);
    }
  } else if (['error', 'stopped', 'unknown', 'recoverable'].includes(item.status)) {
    renderResultActions(buttons, batch, item);
  }

  bottom.append(buttons);
  card.append(wrap, bottom);
  return card;
}

function patchCardStatus(item, statusText) {
  const card = document.querySelector(`.image-card[data-item-id="${CSS.escape(item.id)}"]`);
  if (!card) return;
  const titleEl = card.querySelector('.pending-status-title');
  if (titleEl) titleEl.textContent = statusText;
}

function refreshCard(batch, item) {
  const existing = document.querySelector(`.image-card[data-item-id="${CSS.escape(item.id)}"]`);
  if (!existing) {
    renderGallery();
    return;
  }
  const isFlat = galleryView === 'grid' && !selected;
  existing.replaceWith(buildCardElement(batch, item, isFlat));
}

function estimateCardHeight(batch, item, layout) {
  const footerHeight = layout.tier === 'dense' ? 34 : layout.tier === 'compact' ? 54 : 74;
  if (item.blob && item.width && item.height) {
    return layout.cardWidth * (item.height / item.width) + footerHeight;
  }
  return 210 + footerHeight;
}

function renderGallery() {
  const visibleBatchList = matchingBatches();
  const entries = visibleBatchList.flatMap((b) => b.items.map((i) => ({ batch: b, item: i })));

  $('empty').hidden = Boolean(entries.length || batches.length);
  $('gallery').replaceChildren();
  const layout = computeGalleryLayout();
  updateZoomControls(layout);
  $('exportAll').disabled = !entries.some((e) => e.item.blob);

  if (!entries.length && batches.length) {
    $('gallery').classList.remove('grouped-view');
    const noMatch = element('div', 'empty-state');
    noMatch.append(
      element('h3', '', '没有匹配的创作记录'),
      element('p', '', '换个关键词试试，或清空搜索框查看全部历史。')
    );
    $('gallery').append(noMatch);
    return;
  }

  const isFlat = galleryView === 'grid' && !selected;
  $('gallery').classList.toggle('grouped-view', !isFlat && !selected);

  if (isFlat) {
    const masonry = element('div', 'masonry-grid');
    const colCount = layout.cols;
    const colEls = Array.from({ length: colCount }, () => {
      const col = element('div', 'masonry-col');
      masonry.append(col);
      return col;
    });
    const colHeights = new Array(colCount).fill(0);

    for (const { batch, item } of entries) {
      let bestCol = 0;
      for (let i = 1; i < colCount; i++) {
        if (colHeights[i] < colHeights[bestCol]) bestCol = i;
      }
      colEls[bestCol].append(buildCardElement(batch, item, true));
      colHeights[bestCol] += estimateCardHeight(batch, item, layout) + layout.gap;
    }

    $('gallery').append(masonry);
    return;
  }

  for (const batch of visibleBatchList) {
    const group = element('section', 'batch-group');
    group.dataset.sizeClass = !selected && batch.items.length <= 2 ? 'compact' : 'wide';

    const header = element('div', 'batch-group-header');
    const meta = element('div', 'batch-group-meta');
    const timeText = new Date(batch.created).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
    meta.append(
      element('span', 'batch-time', timeText),
      element('span', 'batch-snippet', batch.prompt || ''),
      element('span', 'batch-model-pill', batch.config?.model || defaults.model)
    );

    const actions = element('div', 'batch-group-actions');
    const reuseBtn = element('button', 'button secondary', '复用');
    reuseBtn.type = 'button';
    reuseBtn.onclick = () => reuseBatch(batch);
    const delBtn = element('button', 'button secondary danger-ghost', '删除本组');
    delBtn.type = 'button';
    delBtn.disabled = Boolean(active?.batch === batch || submitting || deleting);
    delBtn.onclick = () => deleteBatch(batch);
    actions.append(reuseBtn, delBtn);

    header.append(meta, actions);
    group.append(header);

    const grid = element('div', 'batch-grid');
    grid.dataset.orientation = parseAspectRatio(batch.size).orientation;
    grid.dataset.count = String(batch.items.length);
    for (const item of batch.items) {
      grid.append(buildCardElement(batch, item, false));
    }
    group.append(grid);
    $('gallery').append(group);
  }
}

$('batchSelect').onchange = (e) => {
  selected = e.target.value;
  render();
};

$('historySearch').oninput = (e) => {
  searchQuery = e.target.value;
  renderGallery();
};

$('deleteBatch').onclick = () => {
  const curr = currentBatch();
  if (curr) deleteBatch(curr);
};

/* ---------------- Reuse, Prompts & Preview ---------------- */

function reuseBatch(b) {
  if (!b) return;
  $('prompt').value = b.prompt;
  refs = (b.refs || []).map((r) => ({ ...r }));
  $('size').value = b.size;
  $('quality').value = b.quality;
  $('count').value = b.items.length;
  $('concurrency').value = b.concurrency;

  // Preserve current active global profile unless the batch clearly maps to an existing saved profile.
  const matchedProfile =
    (b.profileId && profiles.find((p) => p.id === b.profileId)) ||
    profiles.find((p) => p.baseUrl === b.config?.baseUrl && p.model === b.config?.model);
  if (matchedProfile && matchedProfile.id !== activeProfileId) {
    activeProfileId = matchedProfile.id;
    try {
      localStorage.setItem(STORAGE_KEYS.activeProfileId, activeProfileId);
    } catch {}
    syncActiveProfileState();
    syncLegacyStorage();
  }

  updatePrompt();
  renderRefs();
  markRatio();
  $('count').oninput();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('已复用本组提示词、参考图及创作参数');
}

$('reuse').onclick = () => reuseBatch(currentBatch());

function showPrompt(batch) {
  promptBatch = batch;
  $('historyPrompt').value = batch.prompt || '';
  const quality =
    { high: '高质量', medium: '中等质量', low: '低质量', auto: '自动' }[batch.quality] ||
    batch.quality;
  $('historyPromptMeta').textContent = [
    new Date(batch.created).toLocaleString('zh-CN'),
    batch.config?.model,
    (batch.size || '').replace(/x/g, ' × '),
    quality,
  ]
    .filter(Boolean)
    .join(' · ');
  const hasNotes = Boolean(batch.effectivePrompt && batch.effectivePrompt !== batch.prompt);
  $('historyPromptDetails').hidden = !hasNotes;
  $('historyPromptDetails').open = false;
  $('historyEffectivePrompt').textContent = hasNotes ? batch.effectivePrompt : '';
  if (!$('promptHistory').open) $('promptHistory').showModal();
}

$('copyHistoryPrompt').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('historyPrompt').value);
    toast('提示词已复制');
  } catch {
    $('historyPrompt').focus();
    $('historyPrompt').select();
    toast('当前浏览器无法自动复制，已选中提示词，可手动复制。');
  }
};

$('reuseHistoryPrompt').onclick = () => {
  if (!promptBatch) return;
  $('promptHistory').close();
  if ($('preview').open) $('preview').close();
  reuseBatch(promptBatch);
};

$('previewPrompt').onclick = () => {
  const batch = batches.find((b) => b.items.includes(previewItem));
  if (batch) showPrompt(batch);
};

function setPreviewZoom(zoomed) {
  $('previewStage').classList.toggle('zoomed', zoomed);
  $('previewZoom').textContent = zoomed ? '适应屏幕' : '1:1 原图';
}

function showPreview(item, batchHint = null) {
  previewItem = item;
  const ownerBatch = batchHint || batches.find((b) => b.items.includes(item));
  $('previewPrompt').hidden = !ownerBatch;
  $('previewImage').src = urlFor(item.blob);
  $('previewTitle').textContent = item.name || `生成结果 ${item.number}`;
  if (ownerBatch && item.width && item.height) {
    const modelName = item.usedModel || ownerBatch.config?.model || '';
    $('previewMeta').textContent = `${item.width} × ${item.height} · ${modelName} · ${(ownerBatch.prompt || '').slice(0, 60)}`;
  } else {
    $('previewMeta').textContent = '';
  }
  setPreviewZoom(false);
  if (!$('preview').open) $('preview').showModal();
}

$('previewZoom').onclick = () => {
  setPreviewZoom(!$('previewStage').classList.contains('zoomed'));
};
$('previewImage').onclick = () => {
  setPreviewZoom(!$('previewStage').classList.contains('zoomed'));
};

function movePreview(direction) {
  const list = visibleItems()
    .map((e) => e.item)
    .filter((i) => i.blob);
  if (!list.length) return;
  const idx = list.indexOf(previewItem);
  showPreview(list[(idx + direction + list.length) % list.length]);
}

$('prevImage').onclick = () => movePreview(-1);
$('nextImage').onclick = () => movePreview(1);

/* ---------------- Export, Copy & Share ---------------- */

function download(item) {
  const a = element('a');
  a.href = urlFor(item.blob);
  a.download = item.name || 'shiguang.png';
  document.body.append(a);
  a.click();
  a.remove();
}

async function asPNG(blob) {
  if (blob.type === 'image/png') return blob;
  const image = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  canvas.getContext('2d').drawImage(image, 0, 0);
  image.close();
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

async function copyImage(item) {
  try {
    if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error();
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': asPNG(item.blob) })]);
    toast('图片已复制，可以粘贴到微信');
  } catch {
    toast('当前浏览器无法复制图片，请下载后发送。');
  }
}

$('previewDownload').onclick = () => download(previewItem);
$('previewCopy').onclick = () => copyImage(previewItem);
$('previewShare').onclick = async () => {
  const file = new File([previewItem.blob], previewItem.name || 'shiguang.png', {
    type: previewItem.blob.type,
  });
  if (!navigator.canShare?.({ files: [file] })) {
    toast('当前浏览器不支持图片分享，请使用复制或下载');
    return;
  }
  try {
    await navigator.share({ files: [file] });
  } catch (err) {
    if (err.name !== 'AbortError') toast('分享失败，请使用下载');
  }
};
$('previewUse').onclick = () => {
  addFiles([
    new File([previewItem.blob], previewItem.name || 'reference.png', {
      type: previewItem.blob.type,
    }),
  ]);
  $('preview').close();
  window.scrollTo({ top: 0, behavior: 'smooth' });
};

$('pickDir').onclick = async () => {
  if (!window.showDirectoryPicker) {
    toast('此浏览器不支持选择目录，请使用下载按钮；电脑端推荐 Chrome 或 Edge。');
    return;
  }
  try {
    directory = await window.showDirectoryPicker({ mode: 'readwrite' });
    $('saveDirInfo').hidden = false;
    $('saveDirInfo').textContent = `保存目录：${directory.name} · 后续生成图片自动保存到这里`;
    $('exportAll').textContent = '保存本组';
    toast('已选择目录，后续图片会自动保存');
  } catch (err) {
    if (err.name !== 'AbortError') toast('无法访问此目录，请选择其他文件夹');
  }
};

async function saveToDirectory(item) {
  try {
    const handle = await directory.getFileHandle(item.name, { create: true });
    const w = await handle.createWritable();
    await w.write(item.blob);
    await w.close();
  } catch {
    throw new Error('图片已生成，但目录写入失败，请用下载按钮保存。');
  }
}

$('exportAll').onclick = async () => {
  const items = visibleItems()
    .map((e) => e.item)
    .filter((i) => i.blob);
  if (!items.length) return;
  if (directory) {
    for (const i of items) {
      try {
        await saveToDirectory(i);
      } catch (err) {
        toast(err.message);
        return;
      }
    }
    toast(`已保存 ${items.length} 张到 ${directory.name}`);
  } else {
    for (const i of items) {
      download(i);
      await new Promise((r) => setTimeout(r, 250));
    }
    toast('已请求下载。若未全部下载，请允许此网站下载多个文件。');
  }
};

/* ---------------- Mobile Bottom Nav ---------------- */

for (const btn of document.querySelectorAll('.mobile-nav-btn')) {
  btn.onclick = () => {
    document.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    const targetEl = $(btn.dataset.target);
    targetEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
}

/* ---------------- Recovery Form ---------------- */

$('recoverForm').onsubmit = async (e) => {
  e.preventDefault();
  if (!recoveryTarget || active || submitting || deleting) return;
  const input = $('recoveryInput').value.trim();
  try {
    const recovery = extractRecoveryFromText(input);
    const { batch, item } = recoveryTarget;
    item.recovery = recovery;
    item.status = 'recoverable';
    item.error = '';
    delete item.stage;
    delete item.diagnostic;
    delete item.httpStatus;
    recoveryTarget = null;
    $('recoverResult').close();

    const targetKey = (item.usedProfileId && getProfileKey(item.usedProfileId)) || key;
    if (recovery.taskId && !targetKey) {
      renderGallery();
      openSettings(item.usedProfileId || activeProfileId);
      await storeBatch(batch);
      return;
    }
    await runBatch(
      batch,
      [item.id],
      item.overrideConfig
        ? {
            overrideConfig: item.overrideConfig,
            overrideKey: targetKey,
            overrideProfileId: item.usedProfileId,
            overrideProfileName: item.usedProfileName,
          }
        : null
    );
  } catch (err) {
    toast(err.message);
  }
};

/* ---------------- Boot ---------------- */

window.addEventListener('beforeunload', (e) => {
  if (active) {
    e.preventDefault();
    e.returnValue = '';
  }
});

readConfig();
const historyReady = loadBatches().catch(() =>
  toast('当前浏览器无法保存历史，建议下载生成结果。')
);
await restoreDraft();
await historyReady;
render();
resumeInterruptedTasks();

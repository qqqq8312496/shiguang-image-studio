const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
const target=process.env.TEST_URL||'http://127.0.0.1:8765/';
(async()=>{
 const browser=await chromium.launch({headless:true,channel:'msedge'});
 const context=await browser.newContext({viewport:{width:390,height:844}});
 const page=await context.newPage();const errors=[];let submissions=0;
 page.on('pageerror',e=>errors.push(e.message));
 await context.route('**/v1/images/**',route=>{submissions++;return route.abort();});
 const ready=async p=>{await p.waitForFunction(()=>document.querySelector('#composerFields')&&!document.querySelector('#composerFields').disabled);};
 const save=async()=>{await page.locator('#settingsForm button[type=submit]').click();};
 const saved=async expected=>{
  const deadline=Date.now()+5000;
  let roles;
  do{
   roles=await page.evaluate(async()=>{
    const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('shiguang-drafts');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
    try{
     const refs=await new Promise((resolve,reject)=>{const request=db.transaction('draft').objectStore('draft').get('references');request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
     return refs?.map(ref=>ref.role);
    }finally{db.close();}
   });
   if(roles&&roles.length===expected.length&&roles.every((role,i)=>role===expected[i]))return;
   await new Promise(resolve=>setTimeout(resolve,25));
  }while(Date.now()<deadline);
  assert.deepEqual(roles,expected,'Expected stored reference roles before reloading');
 };
 await page.goto(target);await ready(page);
 await page.locator('#settingsOpen').click();assert.equal(await page.locator('#rememberKey').isChecked(),false);
 await page.locator('#apiKey').fill('memory-only-test-key');await save();await page.reload();await ready(page);
 await page.locator('#settingsOpen').click();assert.equal(await page.locator('#apiKey').inputValue(),'');
 await page.locator('#apiKey').fill('remembered-test-key');await page.locator('#rememberKey').check();await save();
 const fixture=await page.screenshot({clip:{x:10,y:10,width:60,height:60}});
 await page.locator('#prompt').fill('蛋卷写贺卡，保留白色脖子和头部细节。');
 await page.locator('[data-size="1360x2048"]').click();await page.locator('#quality').selectOption('medium');
 await page.locator('#count').fill('3');await page.locator('#concurrency').fill('2');
 await page.locator('#fileInput').setInputFiles([{name:'room.png',mimeType:'image/png',buffer:fixture},{name:'dog.png',mimeType:'image/png',buffer:fixture}]);
 await page.waitForFunction(()=>document.querySelectorAll('.reference').length===2);await saved(['free','free']);
 await page.locator('.reference select').nth(0).selectOption('background');await page.locator('.reference select').nth(1).selectOption('subject');await saved(['background','subject']);
 await page.locator('#prompt').fill('最后一笔也保留');await page.reload();await ready(page);
 assert.equal(await page.locator('#prompt').inputValue(),'最后一笔也保留');assert.equal(await page.locator('#size').inputValue(),'1360x2048');assert.equal(await page.locator('#quality').inputValue(),'medium');assert.equal(await page.locator('#count').inputValue(),'3');assert.equal(await page.locator('#concurrency').inputValue(),'2');
 assert.equal(await page.locator('.reference').count(),2);assert.equal(await page.locator('.reference select').nth(0).inputValue(),'background');assert.equal(await page.locator('.reference select').nth(1).inputValue(),'subject');assert.ok((await page.locator('#mode').innerText()).startsWith('图生图'));
 const bytes=await page.evaluate(async()=>{const db=await new Promise(r=>{const q=indexedDB.open('shiguang-drafts');q.onsuccess=()=>r(q.result);});const refs=await new Promise(r=>{const q=db.transaction('draft').objectStore('draft').get('references');q.onsuccess=()=>r(q.result);});return Array.from(new Uint8Array(await refs[0].blob.arrayBuffer()));});assert.deepEqual(Buffer.from(bytes),fixture);
 await page.locator('#settingsOpen').click();assert.equal(await page.locator('#apiKey').inputValue(),'remembered-test-key');assert.equal(await page.locator('#rememberKey').isChecked(),true);
 assert.ok(!await page.evaluate(()=>localStorage.getItem('shiguang.draft').includes('remembered-test-key')));
 await page.screenshot({path:'test-results/persistence-settings-mobile.png',fullPage:true});await page.locator('[data-close=settings]').click();
 const second=await context.newPage();await second.goto(target);await ready(second);assert.equal(await second.locator('#prompt').inputValue(),'最后一笔也保留');assert.equal(await second.locator('.reference').count(),2);await second.close();
 await page.locator('.reference button').first().click();await saved(['subject']);await page.reload();await ready(page);assert.equal(await page.locator('.reference').count(),1);assert.equal(await page.locator('.reference select').inputValue(),'subject');
 await page.locator('#settingsOpen').click();await page.locator('#rememberKey').uncheck();await save();assert.equal(await page.evaluate(()=>localStorage.getItem('shiguang.apiKey')),null);await page.reload();await ready(page);await page.locator('#settingsOpen').click();assert.equal(await page.locator('#apiKey').inputValue(),'');await page.locator('[data-close=settings]').click();
 // Existing batches must survive clearing the current prompt and reference, and refresh must never submit them.
 await page.evaluate(async()=>{const db=await new Promise(r=>{const q=indexedDB.open('shiguang-studio');q.onsuccess=()=>r(q.result);});await new Promise((resolve,reject)=>{const tx=db.transaction('batches','readwrite');tx.objectStore('batches').put({id:'old-history',created:Date.now(),prompt:'历史内容',refs:[],config:{model:'gpt-image-2.5'},size:'2048x1152',quality:'high',concurrency:1,items:[{id:'old-task',number:1,status:'queued'}]});tx.oncomplete=resolve;tx.onerror=reject;});});
 await page.locator('#prompt').fill('');await page.locator('.reference button').click();await saved([]);
 await page.reload();await ready(page);await page.waitForFunction(()=>document.querySelectorAll('.image-card').length===1);assert.equal(await page.locator('#prompt').inputValue(),'');assert.equal(await page.locator('.reference').count(),0);assert.ok(await page.locator('#mode').isHidden());assert.equal(await page.locator('#count').inputValue(),'3');assert.equal(await page.locator('#size').inputValue(),'1360x2048');assert.equal(await page.locator('#quality').inputValue(),'medium');assert.equal(await page.locator('#concurrency').inputValue(),'2');
 assert.equal(await page.getByRole('button',{name:'重试此张'}).count(),1);assert.equal(submissions,0);
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));assert.deepEqual(errors,[]);
 console.log('PASS: optional key storage/forget, refresh/new tab restores prompt and original reference bytes/roles/parameters, clearing prompt and references persists, existing history preserved, no automatic API submissions, mobile layout.');
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1);});

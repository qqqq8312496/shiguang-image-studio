const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage();
  await page.goto(process.env.TEST_URL||'http://127.0.0.1:8765/');
  await page.waitForFunction(()=>!document.querySelector('#composerFields').disabled);
  const fixture=await page.screenshot({clip:{x:0,y:0,width:64,height:64}});
  const calls=[];let probeStatus=404,paidStatus=200;
  await page.route('https://www.kuaiaiapi.com/**',async route=>{
   const r=route.request(),probe=r.headers().authorization==='Bearer shiguang-route-check-invalid-key';
   const headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,OPTIONS'};
   if(r.method()==='OPTIONS')return route.fulfill({status:204,headers});
   calls.push({probe,path:new URL(r.url()).pathname,method:r.method(),body:r.postData(),authorization:r.headers().authorization});
   if(probe){
    if(probeStatus==='network')return route.abort();
    return route.fulfill({status:probeStatus,headers,contentType:'application/json',body:JSON.stringify({error:{message:probeStatus===404?'Invalid URL':'Invalid token'}})});
   }
   return route.fulfill({status:paidStatus,headers,contentType:'application/json',body:JSON.stringify(paidStatus===200?{data:[{b64_json:fixture.toString('base64')}]}:{error:{message:'Invalid URL'}})});
  });
  const run=async({baseUrl='https://www.kuaiaiapi.com/v1',refs=false,requestMode='auto',tag=''})=>page.evaluate(async args=>{
   const {defaults,generateImage,endpoint}=await import('./api.js?v=20261129-recovery'+args.tag);
   const config={...defaults,baseUrl:args.baseUrl,model:'gpt-image-2.6-sunburst',requestMode:args.requestMode};
   const refs=args.refs?[{blob:new Blob(['one'],{type:'image/png'}),name:'one.png'},{blob:new Blob(['two'],{type:'image/png'}),name:'two.png'}]:[];
   try{const image=await generateImage({config,key:'test-routing-user-key',prompt:'private test description',refs,size:'1360x2048',quality:'high',signal:new AbortController().signal,onStatus:()=>{}});return {ok:true,width:image.width,url:endpoint(config,'/v1/images/generations')};}
   catch(e){return {ok:false,stage:e.stage,message:e.message,outcome:e.outcome};}
  },{baseUrl,refs,requestMode,tag});
  // Reproduce the user's saved /v1 address and a provider that removed async routes.
  assert.equal((await run({})).ok,true);
  assert.deepEqual(calls.map(c=>[c.probe,c.path]),[[true,'/v1/images/generations/async'],[false,'/v1/images/generations']]);
  assert.ok(calls[0].body.includes('__shiguang_route_check__'));assert.ok(!calls[0].body.includes('private test description'));assert.equal(calls[0].authorization,'Bearer shiguang-route-check-invalid-key');
  const request=JSON.parse(calls[1].body);assert.equal(request.model,'gpt-image-2.6-sunburst');assert.equal(request.size,'1360x2048');assert.equal(request.quality,'high');assert.equal(request.prompt,'private test description');
  await run({});assert.equal(calls.filter(c=>c.probe).length,1,'Route check should be cached');
  await run({refs:true});assert.equal(calls.at(-2).path,'/v1/images/edits/async');assert.equal(calls.at(-1).path,'/v1/images/edits');assert.equal((calls.at(-1).body.match(/name="image\[\]"/g)||[]).length,2);
  assert.ok(calls.every(c=>!c.path.includes('/v1/v1/')));
  // Available routes keep task mode; a later real failure must never trigger another POST.
  probeStatus=401;paidStatus=404;calls.length=0;
  const failed=await run({tag:'&available'});assert.equal(failed.ok,false);assert.equal(failed.stage,'submission');assert.equal(failed.outcome,'failed');
  assert.deepEqual(calls.map(c=>c.path),['/v1/images/generations/async','/v1/images/generations/async']);assert.equal(calls.filter(c=>!c.probe).length,1);
  // No actual generation is sent when the compatibility check itself loses its connection.
  probeStatus='network';calls.length=0;
  const disconnected=await run({tag:'&offline'});assert.equal(disconnected.stage,'preflight');assert.equal(disconnected.outcome,'failed');assert.equal(calls.filter(c=>!c.probe).length,0);
  // Explicit choices bypass automatic probing.
  paidStatus=200;calls.length=0;await run({requestMode:'direct'});assert.deepEqual(calls.map(c=>c.path),['/v1/images/generations']);
  calls.length=0;await run({requestMode:'async'});assert.deepEqual(calls.map(c=>c.path),['/v1/images/generations/async']);
  const normalized=await page.evaluate(async()=>{const {endpoint,defaults}=await import('./api.js?v=20261129-recovery');return [endpoint({...defaults,baseUrl:'https://example.invalid/v1/'},'/v1/images/edits'),endpoint({...defaults,baseUrl:'https://example.invalid/proxy/v1'},'/v1/images/tasks/test'),endpoint({...defaults,baseUrl:'https://example.invalid/proxy'},'/v1/images/generations')];});
  assert.deepEqual(normalized,['https://example.invalid/v1/images/edits','https://example.invalid/proxy/v1/images/tasks/test','https://example.invalid/proxy/v1/images/generations']);
  console.log('PASS: removed async routes detected before paid submission, no real credentials/prompts in probes, cached routing, text and multi-image direct compatibility, /v1 deduplication, no paid fallback/retry, preflight failures never generate, explicit choices and proxy paths retained.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exit(1)});

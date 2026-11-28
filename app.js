import {defaults,endpoint,generateImage,isRejectedRequest,resolveSubmissionPath} from './api.js?v=20261129-recovery';
const $=id=>document.getElementById(id);
let config={...defaults}, key='', refs=[], batches=[], selected='', active=null, submitting=false, directory=null, previewItem=null, db=null;
const urls=new Map();
let interruptedToResume=[], recoveryTarget=null, promptBatch=null;
let deleting=false;
const states={queued:'等待生成',running:'正在生成',done:'已完成',error:'生成失败',unknown:'结果待确认',recoverable:'结果待获取',stopped:'已停止'};
let restoringDraft=true, draftDBPromise=null, draftTextError=false, draftRefsError=false;
const draftFields=['prompt','size','quality','count','concurrency'];
function draftStatus(){
  const warning=$('draftWarning');
  warning.hidden=!(draftTextError||draftRefsError);
  warning.textContent=warning.hidden?'':'草稿未完整保存，请检查浏览器存储。';
}
function saveDraftText(){
  if(restoringDraft)return;
  try{
    // Synchronous, small writes keep even the last keystroke across a quick refresh.
    localStorage.setItem('shiguang.draft',JSON.stringify(Object.fromEntries(draftFields.map(id=>[id,$(id).value]))));
    draftTextError=false;
  }catch{draftTextError=true;}
  draftStatus();
}
function draftDB(){
  if(!draftDBPromise)draftDBPromise=new Promise((resolve,reject)=>{
    const request=indexedDB.open('shiguang-drafts',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('draft');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
  return draftDBPromise;
}
async function saveDraftReferences(){
  if(restoringDraft)return;
  const snapshot=refs.map(({name,blob,role})=>({name,blob,role}));
  try{
    const connection=await draftDB();
    await new Promise((resolve,reject)=>{
      const tx=connection.transaction('draft','readwrite');
      tx.objectStore('draft').put(snapshot,'references');
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);tx.onerror=()=>reject(tx.error);
    });
    draftRefsError=false;
  }catch{draftRefsError=true;}
  finally{draftStatus();}
}
async function restoreDraft(){
  try{
    const draft=JSON.parse(localStorage.getItem('shiguang.draft')||'null');
    if(draft && typeof draft==='object'){
      if(typeof draft.prompt==='string')$('prompt').value=draft.prompt.slice(0,32000);
      if(typeof draft.size==='string' && draft.size)$('size').value=draft.size;
      if(['high','medium','low','auto'].includes(draft.quality))$('quality').value=draft.quality;
      for(const [id,max]of [['count',20],['concurrency',6]]){
        const n=Number(draft[id]);if(Number.isInteger(n)&&n>=1&&n<=max)$(id).value=n;
      }
    }
  }catch{draftTextError=true;}
  try{
    const connection=await draftDB();
    const saved=await new Promise((resolve,reject)=>{
      const request=connection.transaction('draft').objectStore('draft').get('references');
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
    });
    if(Array.isArray(saved))refs=saved.filter(r=>r && r.blob instanceof Blob).slice(0,16).map(r=>({name:typeof r.name==='string'?r.name:'reference.png',blob:r.blob,role:['free','subject','background','style'].includes(r.role)?r.role:'free'}));
  }catch{draftRefsError=true;}
  updatePrompt();renderRefs();markRatio();$('countBadge').textContent=$('count').value+' 张';
  restoringDraft=false;$('composerFields').disabled=false;draftStatus();
}
document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveDraftText();});
window.addEventListener('pagehide',saveDraftText);

const typographyFields=[
  ['promptFontSize','--prompt-font-size','14','px'],
  ['promptLineHeight','--prompt-line-height','1.6',''],
  ['promptLetterSpacing','--prompt-letter-spacing','0','px']
];
const typographyStorage='shiguang.promptTypography';
const typographyPanel=$('promptTypography');

function setPromptTypography(values,persist=false){
  const preferences={};
  for(const [id,property,fallback,unit] of typographyFields){
    const input=$(id);
    const value=[...input.options].some(option=>option.value===values?.[id])?values[id]:fallback;
    input.value=value;
    $('prompt').style.setProperty(property,value+unit);
    preferences[id]=value;
  }
  if(persist){
    try{localStorage.setItem(typographyStorage,JSON.stringify(preferences));}catch{}
  }
}

try{setPromptTypography(JSON.parse(localStorage.getItem(typographyStorage)||'null'));}catch{}
for(const [id] of typographyFields){
  $(id).addEventListener('change',()=>{
    const values=Object.fromEntries(typographyFields.map(([field])=>[field,$(field).value]));
    setPromptTypography(values,true);
  });
}
$('resetPromptTypography').onclick=()=>setPromptTypography(null,true);
document.addEventListener('click',event=>{
  if(typographyPanel.open&&!typographyPanel.contains(event.target))typographyPanel.open=false;
});
typographyPanel.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&typographyPanel.open){
    typographyPanel.open=false;
    typographyPanel.querySelector('summary').focus();
  }
});
function toast(message){const el=document.createElement('div');el.className='toast';el.textContent=message;$('toasts').append(el);setTimeout(()=>el.remove(),6500);}
function element(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;return el;}
function urlFor(blob){if(!urls.has(blob))urls.set(blob,URL.createObjectURL(blob));return urls.get(blob);}
let rememberKey=false;
function readConfig(){try{config={...defaults,...JSON.parse(localStorage.getItem('shiguang.config')||'{}')};}catch{config={...defaults};}for(const k of Object.keys(defaults)){if($(k))$(k).value=k==='extra'?JSON.stringify(config[k],null,2):config[k];}$('modelLabel').textContent=config.model;try{key=localStorage.getItem('shiguang.apiKey')||'';rememberKey=Boolean(key);}catch{}$('rememberKey').checked=rememberKey;$('settingsOpen').classList.toggle('connected',Boolean(key));}
function settingsConfig(){const result={};for(const k of Object.keys(defaults))result[k]=$(k).value.trim();result.timeout=Number(result.timeout);result.pollSeconds=Number(result.pollSeconds);result.extra=JSON.parse(result.extra||'{}');if(!result.extra||Array.isArray(result.extra)||typeof result.extra!=='object')throw new Error('额外参数必须是 JSON 对象。');for(const p of [result.generationPath,result.editPath,result.taskPath,result.asyncGenerationPath,result.asyncEditPath])endpoint(result,p);return result;}
function openSettings(){$('apiKey').value=key;$('rememberKey').checked=rememberKey;$('settings').showModal();}
$('settingsOpen').onclick=openSettings;
document.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>$(b.dataset.close).close());
$('settingsForm').onsubmit=e=>{
  e.preventDefault();
  try {
    const nextConfig=settingsConfig();
    const nextKey=$('apiKey').value.trim();
    const nextRemember=$('rememberKey').checked && Boolean(nextKey);
    // Keep the optional credential outside settings/history/draft records.
    if(nextRemember)localStorage.setItem('shiguang.apiKey',nextKey);
    else localStorage.removeItem('shiguang.apiKey');
    localStorage.setItem('shiguang.config',JSON.stringify(nextConfig));
    config=nextConfig;key=nextKey;rememberKey=nextRemember;
    $('rememberKey').checked=rememberKey;
    $('modelLabel').textContent=config.model;
    $('settingsOpen').classList.toggle('connected',Boolean(key));
    $('settings').close();resumeInterruptedTasks();toast(rememberKey?'设置已保存，刷新后会记住 API Key':'设置已保存，API Key 仅本次使用');
  }catch(e){toast(['QuotaExceededError','SecurityError'].includes(e.name)?'浏览器不允许保存设置，请检查存储权限或退出无痕模式。':e.message);}
};
$('testConnection').onclick=async()=>{
  try{
    const c=settingsConfig();$('connectionResult').textContent='正在检查接口连接…';
    const signal=AbortSignal.timeout(30000);
    const path=await resolveSubmissionPath(c,false,signal);
    const r=await fetch(endpoint(c,path),{method:'POST',credentials:'omit',headers:{Authorization:'Bearer cors-check-invalid-key','Content-Type':'application/json'},body:JSON.stringify({model:'__shiguang_connection_check__',prompt:'',n:0}),signal});
    $('connectionResult').textContent=[401,403].includes(r.status)?`接口可访问（HTTP ${r.status}）；本次将使用 ${path.endsWith('/async')?'任务模式':'直接等待结果'}。未使用真实密钥，不验证余额或模型。`:[404,405].includes(r.status)?'接口路径不存在，请选择自动连接或核对服务商的接口路径。':`接口响应 HTTP ${r.status}。此检查不验证模型和余额。`;
  }catch(e){$('connectionResult').textContent='未能完成接口检查：'+e.message;}
};
function openDB(){return new Promise((resolve,reject)=>{const req=indexedDB.open('shiguang-studio',1);req.onupgradeneeded=()=>req.result.createObjectStore('batches',{keyPath:'id'});req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});}
async function storeBatch(batch){if(!db)return;try{await new Promise((resolve,reject)=>{const tx=db.transaction('batches','readwrite');tx.objectStore('batches').put(batch);tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});}catch{toast('浏览器存储空间不足，请立即下载图片；当前页面仍可使用。');}}
async function loadBatches(){
  db=await openDB();
  batches=await new Promise((resolve,reject)=>{const req=db.transaction('batches').objectStore('batches').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);});
  batches.sort((a,b)=>b.created-a.created);
  for(const batch of batches){
    for(const item of batch.items){
      if(['queued','running'].includes(item.status)){
        const wasRunning=item.status==='running';
        item.status=item.recovery?'recoverable':wasRunning?'unknown':'stopped';
        item.stage=wasRunning&&!item.recovery?'submission':item.stage;
        item.error=item.recovery?'上次等待已中断，已有任务信息已保存，可以继续获取。':wasRunning?'上次连接已中断，网页未收到结果。请先查服务商后台，避免重复生成。':'上次未完成提交；确认后可手动生成。';
        if(item.recovery&&Date.now()-batch.created<86400000)interruptedToResume.push({batch,id:item.id});
      }else if(item.stage==='submission'&&!item.recovery&&['error','unknown'].includes(item.status)){
        // Older records may put the HTTP status in the message rather than its own field.
        const httpStatus=item.httpStatus||Number(item.error?.match(/\bHTTP\s+([45]\d{2})\b/i)?.[1])||null;
        if(httpStatus)item.httpStatus=httpStatus;
        if(isRejectedRequest(httpStatus))item.status='error';
        else if(httpStatus||/无法读取接口响应|未能收到完整接口响应|等待接口响应超时|网络连接中断/.test(item.error||''))item.status='unknown';
      }
    }
  }
}
async function resumeInterruptedTasks(){
  if(!key||active||submitting||deleting)return;
  const pending=interruptedToResume;interruptedToResume=[];
  for(const batch of [...new Set(pending.map(x=>x.batch))]){
    if(active||submitting||deleting){interruptedToResume.push(...pending.filter(x=>x.batch===batch));continue;}
    const ids=pending.filter(x=>x.batch===batch).map(x=>x.id).filter(id=>batch.items.find(i=>i.id===id)?.recovery);
    if(ids.length)await runBatch(batch,ids);
  }
}
function renderRefs(){$('references').replaceChildren();refs.forEach((ref,i)=>{const card=element('div','reference');const img=element('img');img.src=urlFor(ref.blob);img.alt=`参考图 ${i+1}：${ref.name}`;img.onclick=()=>showPreview({blob:ref.blob,name:ref.name});card.append(img,element('span','index',i+1));const del=element('button','', '×');del.type='button';del.title='删除参考图片';del.onclick=()=>{refs.splice(i,1);renderRefs();};const role=element('select');role.setAttribute('aria-label',`参考图 ${i+1} 的角色`);for(const [v,t]of [['free','自由参考'],['subject','主体外观'],['background','背景'],['style','风格']]){const opt=element('option','',t);opt.value=v;role.append(opt);}role.value=ref.role;role.onchange=()=>{if(role.value==='background')for(const r of refs)if(r!==ref&&r.role==='background')r.role='free';ref.role=role.value;renderRefs();};card.append(del,role);$('references').append(card);});$('mode').hidden=!refs.length;$('mode').textContent=refs.length?'图生图 · '+refs.length+' 张':'';$('refHint').hidden=!refs.length;saveDraftReferences();}
async function addFiles(files){for(const f of files){if(!['image/png','image/jpeg','image/webp'].includes(f.type)){toast('支持 PNG、JPG 和 WebP 图片');continue;}if(refs.length>=16){toast('本页面每次最多添加 16 张参考图');break;}if(f.size>30*1024*1024){toast('单张参考图片请控制在 30 MB 内');continue;}try{const bmp=await createImageBitmap(f);bmp.close();refs.push({name:f.name||'pasted.png',blob:f,role:'free'});}catch{toast('这张图片无法读取');}}renderRefs();}
$('fileInput').onchange=async e=>{await addFiles([...e.target.files]);e.target.value='';};
$('dropzone').onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();$('fileInput').click();}};
for(const type of ['dragover','dragenter'])$('dropzone').addEventListener(type,e=>{e.preventDefault();$('dropzone').classList.add('dragover');});
$('dropzone').ondragleave=()=>$('dropzone').classList.remove('dragover');
$('dropzone').ondrop=e=>{e.preventDefault();$('dropzone').classList.remove('dragover');addFiles([...e.dataTransfer.files]);};
document.addEventListener('paste',e=>{if($('settings').open)return;const files=[...(e.clipboardData?.files||[])];if(files.length){e.preventDefault();addFiles(files);}});
document.addEventListener('dragover',e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});document.addEventListener('drop',e=>{if(e.dataTransfer.files.length)e.preventDefault();});
function updatePrompt(){$('promptCount').textContent=$('prompt').value.length+' 字';}$('prompt').oninput=()=>{updatePrompt();saveDraftText();};
$('count').oninput=()=>{$('countBadge').textContent=$('count').value+' 张';saveDraftText();};
$('ratios').onclick=e=>{const b=e.target.closest('[data-size]');if(b){$('size').value=b.dataset.size;markRatio();saveDraftText();}};
function markRatio(){document.querySelectorAll('[data-size]').forEach(b=>{const selected=b.dataset.size===$('size').value;b.classList.toggle('selected',selected);b.setAttribute('aria-pressed',String(selected));});}$('size').oninput=()=>{markRatio();saveDraftText();};
$('quality').onchange=saveDraftText;
$('concurrency').oninput=saveDraftText;
document.querySelectorAll('[data-idea]').forEach(b=>b.onclick=()=>{$('prompt').value=b.dataset.idea;updatePrompt();saveDraftText();$('prompt').focus();});
document.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key==='Enter'&&!document.querySelector('dialog[open]')&&!typographyPanel.open&&!active){$('createForm').requestSubmit();}if($('preview').open&&!$('promptHistory').open){if(e.key==='ArrowLeft')movePreview(-1);if(e.key==='ArrowRight')movePreview(1);}});
function effectivePrompt(prompt,inputs){const notes=[];inputs.forEach((ref,i)=>{if(ref.role==='background')notes.push(`第 ${i+1} 张为唯一背景参考，保持房间、家具布局、透视和光线；其他图片的背景不要混入。`);if(ref.role==='subject')notes.push(`第 ${i+1} 张仅用于主体外观与身份细节参考。`);if(ref.role==='style')notes.push(`第 ${i+1} 张仅用于风格参考。`);});return prompt+(notes.length?'\n\n参考图片分工：\n'+notes.join('\n'):'');}
$('createForm').onsubmit=async e=>{e.preventDefault();if(active||submitting||deleting)return;if(!key){toast('先填写 API Key，就可以开始创作');openSettings();return;}const prompt=$('prompt').value.trim();if(!prompt)return;submitting=true;$('generate').disabled=true;const count=Number($('count').value);const batch={id:crypto.randomUUID(),created:Date.now(),prompt,refs:refs.map(r=>({...r})),config:structuredClone(config),size:$('size').value.trim(),quality:$('quality').value,concurrency:Number($('concurrency').value),items:Array.from({length:count},(_,i)=>({id:crypto.randomUUID(),number:i+1,status:'queued'}))};batch.effectivePrompt=effectivePrompt(prompt,batch.refs);batches.unshift(batch);selected=batch.id;await storeBatch(batch);submitting=false;runBatch(batch);};
async function runBatch(batch,onlyIds=null){
  if(active||submitting||deleting)return;
  const controller=new AbortController();active={batch,controller};const runKey=key;
  const queue=batch.items.filter(i=>onlyIds?onlyIds.includes(i.id):i.status==='queued');
  queue.forEach(i=>{i.status='queued';i.error='';});render();let cursor=0;
  const worker=async()=>{
    while(cursor<queue.length&&!controller.signal.aborted){
      const item=queue[cursor++];item.status='running';item.startedAt=Date.now();await storeBatch(batch);renderGallery();
      try{
        const result=await generateImage({config:batch.config,key:runKey,prompt:batch.effectivePrompt,refs:batch.refs,size:batch.size,quality:batch.quality,signal:controller.signal,resume:item.recovery||null,onCheckpoint:async checkpoint=>{item.recovery=checkpoint;await storeBatch(batch);},onStatus:s=>{item.label=s;renderGallery();}});
        Object.assign(item,result,{status:'done',name:`shiguang_${new Date(batch.created).toISOString().replace(/[:.]/g,'-')}_${String(item.number).padStart(2,'0')}.${result.blob.type==='image/jpeg'?'jpg':result.blob.type==='image/webp'?'webp':'png'}`});
        delete item.recovery;delete item.stage;delete item.diagnostic;delete item.httpStatus;
        if(directory)await saveToDirectory(item).catch(e=>toast(e.message));
      }catch(e){
        if(e.outcome==='failed'&&e.stage==='task')delete item.recovery;
        item.status=item.recovery?'recoverable':e.outcome==='failed'?'error':e.stage==='submission'||controller.signal.aborted?'unknown':'error';
        item.stage=e.stage||'submission';item.diagnostic=e.diagnostic||null;item.httpStatus=e.httpStatus||null;
        const message=String(e.message);
        item.error=runKey?message.split(runKey).join('[hidden]'):message;
      }
      await storeBatch(batch);renderGallery();
    }
  };
  await Promise.all(Array.from({length:Math.min(batch.concurrency,queue.length)},worker));
  for(const i of queue)if(i.status==='queued')i.status=i.recovery?'recoverable':'stopped';
  active=null;await storeBatch(batch);render();
  const good=batch.items.filter(i=>i.status==='done').length;
  toast(`本组已收到 ${good}/${batch.items.length} 张；其余状态见图片卡片`);
}
$('stop').onclick=()=>{if(active){active.controller.abort();toast('已停止等待和后续提交；已提交任务可能仍在服务端生成并计费。');}};
function currentBatch(){return batches.find(b=>b.id===selected);}
function visibleItems(){return (selected?batches.filter(b=>b.id===selected):batches).flatMap(b=>b.items.map(i=>({batch:b,item:i})));}

async function deleteResult(batch,item){
  if(active?.batch===batch||submitting||deleting||!batch.items.includes(item))return;
  if(item.blob&&!confirm('删除这张图片及其在此浏览器中的历史记录？'))return;
  deleting=true;
  render();
  try{
    if(db){
      await new Promise((resolve,reject)=>{
        const transaction=db.transaction('batches','readwrite');
        const store=transaction.objectStore('batches');
        const request=store.get(batch.id);
        request.onsuccess=()=>{
          if(!request.result)return;
          const stored=request.result;
          stored.items=stored.items.filter(entry=>entry.id!==item.id);
          if(stored.items.length)store.put(stored);
          else store.delete(batch.id);
        };
        transaction.oncomplete=resolve;
        transaction.onabort=()=>reject(transaction.error);
      });
    }
    batch.items=batch.items.filter(entry=>entry.id!==item.id);
    interruptedToResume=interruptedToResume.filter(entry=>entry.batch!==batch||entry.id!==item.id);
    if(!batch.items.length){
      batches=batches.filter(entry=>entry!==batch);
      if(selected===batch.id)selected='';
    }
    if(previewItem===item){
      previewItem=null;
      $('previewImage').removeAttribute('src');
    }
    if(recoveryTarget?.item===item)recoveryTarget=null;
    const blob=item.blob;
    if(blob&&urls.has(blob)&&!refs.some(ref=>ref.blob===blob)&&!batches.some(entry=>entry.refs?.some(ref=>ref.blob===blob)||entry.items.some(result=>result.blob===blob))){
      URL.revokeObjectURL(urls.get(blob));
      urls.delete(blob);
    }
    toast(item.blob?'已删除图片':'已删除卡片');
  }catch{
    toast('删除未完成，请稍后重试。');
  }finally{
    deleting=false;
    render();
    resumeInterruptedTasks();
  }
}
function render(){const previous=selected;$('batchSelect').replaceChildren();const all=element('option','','所有创作');all.value='';$('batchSelect').append(all);for(const b of batches){const opt=element('option','',`${new Date(b.created).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})} · ${b.prompt.slice(0,18)} · ${b.items.length} 张`);opt.value=b.id;$('batchSelect').append(opt);}$('batchSelect').value=previous;$('generate').disabled=Boolean(active||submitting||deleting);$('stop').hidden=!active;$('reuse').disabled=!currentBatch();renderGallery();}
function renderPendingResult(item){
  const content=element('div','pending-content');
  if(item.status==='running')content.append(element('div','spinner'));
  const title=(item.status==='running'&&item.label)||states[item.status];
  content.append(element('div','',title));
  if(item.error)content.append(element('p','helper',item.error));
  if(item.status==='unknown'&&!/查(?:看)?(?:服务商)?后台/.test(item.error||'')){
    content.append(element('p','helper','请先查看服务商后台，确认这张图是否已经生成。'));
  }
  if(item.diagnostic){
    const {elapsedMs,phase,online,hidden,httpStatus}=item.diagnostic;
    const parts=[`等待 ${Math.round(elapsedMs/1000)} 秒`,phase==='response-body'?'已收响应头，响应体中断':'未收到响应头',online?'浏览器报告在线':'浏览器报告离线'];
    if(hidden)parts.push('页面在后台');
    if(httpStatus)parts.push('HTTP '+httpStatus);
    const details=element('details','diagnostic');
    details.append(element('summary','','连接详情'),element('p','helper',parts.join('；')));
    content.append(details);
  }
  return content;
}

function renderResultActions(buttons,batch,item){
  const appendButton=(label,action)=>{
    const button=element('button','',label);
    button.disabled=Boolean(active||submitting||deleting);
    button.onclick=action;
    buttons.append(button);
  };
  if(item.recovery){
    let imageURL, sameOrigin=false;
    if(item.recovery.ref){
      try{
        imageURL=new URL(item.recovery.ref,batch.config.baseUrl);
        sameOrigin=imageURL.origin===new URL(batch.config.baseUrl).origin;
      }catch{}
    }
    appendButton('重新获取图片',()=>{
      const needsTaskKey=item.recovery.taskId&&!item.recovery.ref;
      const needsImageKey=sameOrigin&&[401,403].includes(item.httpStatus);
      if(!key&&(needsTaskKey||needsImageKey)){openSettings();return;}
      runBatch(batch,[item.id]);
    });
    if(imageURL&&['https:','http:'].includes(imageURL.protocol)){
      const link=element('a','text-button','打开原图链接');
      link.href=imageURL.href;
      link.target='_blank';
      link.rel='noopener noreferrer';
      buttons.append(link);
    }
    return;
  }
  if(item.status==='error'&&item.stage==='submission'&&[401,403,404,405].includes(item.httpStatus)){
    appendButton('检查设置',openSettings);
    return;
  }
  const unknown=item.status==='unknown';
  const label=unknown?'重新生成（可能扣费）':item.status==='error'&&item.stage!=='preflight'?'重新生成':'重试此张';
  appendButton(label,()=>{
    if(!key){openSettings();return;}
    if(unknown&&!confirm('请先核对服务商后台。重新提交会发起新的生图请求，可能再次扣费。仍要重新生成吗？'))return;
    runBatch(batch,[item.id]);
  });
  if(unknown){
    const more=element('details','result-more');
    const importButton=element('button','','导入后台结果');
    importButton.disabled=Boolean(active||submitting||deleting);
    importButton.onclick=()=>{
      recoveryTarget={batch,item};
      $('recoveryInput').value='';
      $('recoverResult').showModal();
    };
    more.append(element('summary','','更多'),importButton);
    buttons.append(more);
  }
}

function renderGallery(){
  const entries=visibleItems();
  $('empty').hidden=Boolean(entries.length);
  $('gallery').replaceChildren();
  $('exportAll').disabled=!entries.some(e=>e.item.blob);
  for(const {batch,item} of entries){
    const card=element('article','image-card');
    const wrap=element('div',item.blob?'image-wrap':'image-wrap pending-wrap');
    wrap.append(element('span','number',String(item.number).padStart(2,'0')));
    const deleteButton=element('button','card-delete','×');
    deleteButton.type='button';
    const batchRunning=active?.batch===batch;
    deleteButton.disabled=batchRunning||submitting||deleting;
    deleteButton.title=batchRunning?'本组任务结束后可删除':item.blob?'删除图片':'删除卡片';
    deleteButton.setAttribute('aria-label',item.blob?'删除图片':'删除卡片');
    deleteButton.onclick=()=>deleteResult(batch,item);
    wrap.append(deleteButton);
    if(item.blob){
      const img=element('img');
      img.src=urlFor(item.blob);
      img.alt=`生成结果 ${item.number}`;
      img.loading='lazy';
      img.draggable=true;
      img.onclick=()=>showPreview(item);
      img.ondragstart=e=>{
        e.dataTransfer.setData('DownloadURL',`${item.blob.type}:${item.name}:${urlFor(item.blob)}`);
        e.dataTransfer.setData('text/uri-list',urlFor(item.blob));
      };
      wrap.append(img);
    }else{
      wrap.append(renderPendingResult(item));
    }
    const bottom=element('div','card-bottom');
    bottom.append(element('span','',item.blob?`${item.width} × ${item.height}`:batch.config.model));
    const buttons=element('div');
    const promptButton=element('button','','提示词');
    promptButton.onclick=()=>showPrompt(batch);
    buttons.append(promptButton);
    if(item.blob){
      for(const [label,action] of [['放大',()=>showPreview(item)],['复制',()=>copyImage(item)],['下载',()=>download(item)]]){
        const button=element('button','',label);
        button.onclick=action;
        buttons.append(button);
      }
    }else if(['error','stopped','unknown','recoverable'].includes(item.status)){
      renderResultActions(buttons,batch,item);
    }
    bottom.append(buttons);
    card.append(wrap,bottom);
    $('gallery').append(card);
  }
}
$('batchSelect').onchange=e=>{selected=e.target.value;render();};
function reuseBatch(b){if(!b)return;$('prompt').value=b.prompt;refs=b.refs.map(r=>({...r}));$('size').value=b.size;$('quality').value=b.quality;$('count').value=b.items.length;$('concurrency').value=b.concurrency;config={...defaults,...structuredClone(b.config)};for(const k of Object.keys(defaults))$(k).value=k==='extra'?JSON.stringify(config[k],null,2):config[k];$('modelLabel').textContent=config.model;updatePrompt();renderRefs();markRatio();$('count').oninput();window.scrollTo({top:0,behavior:'smooth'});toast('已复用本组提示词、参考图及参数');}
$('reuse').onclick=()=>reuseBatch(currentBatch());
function showPrompt(batch){
  promptBatch=batch;
  $('historyPrompt').value=batch.prompt||'';
  const quality={high:'高质量',medium:'中等质量',low:'低质量',auto:'自动'}[batch.quality]||batch.quality;
  $('historyPromptMeta').textContent=[new Date(batch.created).toLocaleString('zh-CN'),batch.config.model,batch.size.replace(/x/g,' × '),quality].filter(Boolean).join(' · ');
  const hasNotes=Boolean(batch.effectivePrompt&&batch.effectivePrompt!==batch.prompt);
  $('historyPromptDetails').hidden=!hasNotes;$('historyPromptDetails').open=false;
  $('historyEffectivePrompt').textContent=hasNotes?batch.effectivePrompt:'';
  if(!$('promptHistory').open)$('promptHistory').showModal();
}
$('copyHistoryPrompt').onclick=async()=>{
  try{await navigator.clipboard.writeText($('historyPrompt').value);toast('提示词已复制');}
  catch{$('historyPrompt').focus();$('historyPrompt').select();toast('当前浏览器无法自动复制，已选中提示词，可手动复制。');}
};
$('reuseHistoryPrompt').onclick=()=>{
  if(!promptBatch)return;
  $('promptHistory').close();if($('preview').open)$('preview').close();reuseBatch(promptBatch);
};
$('previewPrompt').onclick=()=>{const batch=batches.find(b=>b.items.includes(previewItem));if(batch)showPrompt(batch);};
function showPreview(item){previewItem=item;$('previewPrompt').hidden=!batches.some(b=>b.items.includes(item));$('previewImage').src=urlFor(item.blob);$('previewTitle').textContent=item.name||`生成结果 ${item.number}`;if(!$('preview').open)$('preview').showModal();}
function movePreview(direction){const list=visibleItems().map(e=>e.item).filter(i=>i.blob);if(!list.length)return;const idx=list.indexOf(previewItem);showPreview(list[(idx+direction+list.length)%list.length]);}
$('prevImage').onclick=()=>movePreview(-1);$('nextImage').onclick=()=>movePreview(1);
function download(item){const a=element('a');a.href=urlFor(item.blob);a.download=item.name||'shiguang.png';document.body.append(a);a.click();a.remove();}
async function asPNG(blob){if(blob.type==='image/png')return blob;const image=await createImageBitmap(blob);const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;canvas.getContext('2d').drawImage(image,0,0);image.close();return new Promise(resolve=>canvas.toBlob(resolve,'image/png'));}
async function copyImage(item){try{if(!navigator.clipboard?.write||!window.ClipboardItem)throw new Error();await navigator.clipboard.write([new ClipboardItem({'image/png':asPNG(item.blob)})]);toast('图片已复制，可以粘贴到微信');}catch{toast('当前浏览器无法复制图片，请下载后发送。');}}
$('previewDownload').onclick=()=>download(previewItem);$('previewCopy').onclick=()=>copyImage(previewItem);
$('previewShare').onclick=async()=>{const file=new File([previewItem.blob],previewItem.name||'shiguang.png',{type:previewItem.blob.type});if(!navigator.canShare?.({files:[file]})){toast('当前浏览器不支持图片分享，请使用复制或下载');return;}try{await navigator.share({files:[file]});}catch(e){if(e.name!=='AbortError')toast('分享失败，请使用下载');}};
$('previewUse').onclick=()=>{addFiles([new File([previewItem.blob],previewItem.name||'reference.png',{type:previewItem.blob.type})]);$('preview').close();window.scrollTo({top:0,behavior:'smooth'});};
$('pickDir').onclick=async()=>{if(!window.showDirectoryPicker){toast('此浏览器不支持选择目录，请使用下载按钮；电脑端推荐 Chrome 或 Edge。');return;}try{directory=await window.showDirectoryPicker({mode:'readwrite'});$('saveDirInfo').hidden=false;$('saveDirInfo').textContent=`保存目录：${directory.name} · 后续生成图片自动保存到这里`;$('exportAll').textContent='保存本组';toast('已选择目录，后续图片会自动保存');}catch(e){if(e.name!=='AbortError')toast('无法访问此目录，请选择其他文件夹');}};
async function saveToDirectory(item){try{const handle=await directory.getFileHandle(item.name,{create:true});const w=await handle.createWritable();await w.write(item.blob);await w.close();}catch{throw new Error('图片已生成，但目录写入失败，请用下载按钮保存。');}}
$('exportAll').onclick=async()=>{const items=visibleItems().map(e=>e.item).filter(i=>i.blob);if(!items.length)return;if(directory){for(const i of items)try{await saveToDirectory(i);}catch(e){toast(e.message);return;}toast(`已保存 ${items.length} 张到 ${directory.name}`);}else{for(const i of items){download(i);await new Promise(r=>setTimeout(r,250));}toast('已请求下载。若未全部下载，请允许此网站下载多个文件。');}};
window.addEventListener('beforeunload',e=>{if(active){e.preventDefault();e.returnValue='';}});
readConfig();
const historyReady=loadBatches().catch(()=>toast('当前浏览器无法保存历史，建议下载生成结果。'));
await restoreDraft();
await historyReady;render();resumeInterruptedTasks();

$('recoverForm').onsubmit=async e=>{
  e.preventDefault();if(!recoveryTarget||active||submitting||deleting)return;
  const input=$('recoveryInput').value.trim();let recovery;
  try{
    if(/^https?:/i.test(input)){
      const url=new URL(input);if(url.protocol!=='https:'||url.username||url.password)throw new Error('请使用不含账号密码的 HTTPS 原图网址。');
      recovery={ref:url.href};
    }else{
      if(!/^[A-Za-z0-9_-]{5,200}$/.test(input))throw new Error('请输入服务商提供的任务 ID 或完整 HTTPS 图片网址。');
      recovery={taskId:input};
    }
    const {batch,item}=recoveryTarget;
    item.recovery=recovery;
    item.status='recoverable';
    item.error='';
    delete item.stage;
    delete item.diagnostic;
    delete item.httpStatus;
    recoveryTarget=null;
    $('recoverResult').close();
    if(recovery.taskId&&!key){
      renderGallery();
      openSettings();
      await storeBatch(batch);
      return;
    }
    await runBatch(batch,[item.id]);
  }catch(error){toast(error.message);}
};

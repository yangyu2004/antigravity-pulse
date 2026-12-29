// Production sidecar script under HTTP and an opaque sandboxed iframe. The
// iframe has no module CORS access; its fake SDK bridge serves synthetic data.
import {createServer} from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {panelAppSource,panelPageSource} from '../sidecars/panel/panel-source.mjs';
import {trajectoryMetrics} from '../sidecars/panel/metrics.mjs';
const createTheme=createRequire(import.meta.url)('../compat/theme.cjs');
const repo=join(dirname(fileURLToPath(import.meta.url)),'..');
const preview=process.argv.includes('--preview');
const html=panelPageSource();
const code=panelAppSource(),requests=[],errors=[],results=[];
const id='11111111-1111-1111-1111-111111111111';
const workerId='22222222-2222-2222-2222-222222222222';
const dailyCoordId='33333333-3333-3333-3333-333333333333';
let prefs={language:'en',revision:1},metricsCalls=0,failMetrics=false,rate=38.7;
const transcriptSample={version:1,status:'ready',complete:true,userTokens:100,assistantTokens:200,toolTokens:50,systemTokens:10,totalTokens:360,matchedSteps:4,compactionMarkers:1,imageSteps:0};
const fixtureToday='2026-12-03';
let boardRev=1,boardItems=[],boardTrash=[],boardEvents=[],boardCoordinator={conversationId:null,title:'',updatedAt:null},dispatchCalls=[];
const makeBoardTodos=()=>({
 schema:1,revision:boardRev,updatedAt:new Date().toISOString(),today:fixtureToday,coordinator:boardCoordinator,items:boardItems,trash:boardTrash,trashCount:boardTrash.length,events:boardEvents,
 activeCount:boardItems.filter(i=>!i.done).length,doneCount:boardItems.filter(i=>i.done).length,aiCount:0,assignedCount:boardItems.filter(i=>!i.done&&i.assigneeConversationId).length,
 overdueCount:boardItems.filter(i=>!i.done&&i.dueDate&&i.dueDate<fixtureToday).length,
 todayActiveCount:boardItems.filter(i=>!i.done&&i.dueDate===fixtureToday).length,
 todayDoneCount:boardItems.filter(i=>i.done&&i.dueDate===fixtureToday).length,
 unscheduledCount:boardItems.filter(i=>!i.done&&!i.dueDate).length,
 statusCounts:{todo:boardItems.filter(i=>!i.done&&(i.status||'todo')==='todo').length,in_progress:boardItems.filter(i=>!i.done&&i.status==='in_progress').length,review:boardItems.filter(i=>!i.done&&i.status==='review').length,blocked:boardItems.filter(i=>!i.done&&i.status==='blocked').length,done:boardItems.filter(i=>i.done).length},
 groups:[...new Set(boardItems.filter(i=>!i.done).map(i=>i.group).filter(Boolean))],
 doneGroups:[...new Set(boardItems.filter(i=>i.done).map(i=>i.group).filter(Boolean))],
 allGroups:[...new Set(boardItems.map(i=>i.group).filter(Boolean))],
});
const sampleConversations=[
 {id,title:'20261202【总控】',summary:'',runState:'RUN_STATE_IDLE',running:false,projectId:'p1',pinned:true,updateTime:new Date().toISOString()},
 {id:workerId,title:'Ops Worker Chat',summary:'',runState:'RUN_STATE_RUNNING',running:true,projectId:'p1',pinned:false,updateTime:new Date().toISOString()},
 {id:dailyCoordId,title:'20261203【总控】',summary:'',runState:'RUN_STATE_IDLE',running:false,projectId:'p1',pinned:false,updateTime:new Date().toISOString()},
];
const sample=()=>({connection:'live',serverTime:new Date().toISOString(),quotaUpdatedAt:new Date().toISOString(),preferences:prefs,todos:makeBoardTodos(),groups:[{id:'gemini',name:'Gemini',windows:{'5h':{available:true,remaining:.8,resetAt:new Date(Date.now()+3600000).toISOString()},weekly:{available:true,remaining:.75,resetAt:new Date(Date.now()+86400000).toISOString()}}}],speed:{transcriptStats:transcriptSample,...trajectoryMetrics({trajectory:{cascadeId:id,steps:[{type:'USER_INPUT'}],generatorMetadata:Array.from({length:23},(_,i)=>({chatModel:{modelDisplayName:'Gemini 3.8 Flash',streamingDuration:(100/rate)+'s',timeToFirstToken:'1.2s',usage:{messageId:'fixture-'+i,inputTokens:100,cacheReadTokens:300,outputTokens:100,responseOutputTokens:100,cacheWriteTokens:0,apiProvider:'API_PROVIDER_GOOGLE_GEMINI'},chatStartMetadata:{contextWindowMetadata:{estimatedTokensUsed:20000,maxContextTokens:100000}}}}))}})}});
const server=createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost'),path=url.pathname;requests.push(path);
 if(['/api/metrics','/api/preferences','/api/board','/api/todos','/api/board/dispatch','/api/board/dispatch-auto','/api/board/report','/api/board/accept','/api/board/digest'].includes(path)){
  res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Headers','Content-Type');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if(req.method==='OPTIONS'){res.end();return;}
  res.setHeader('Content-Type','application/json');
  if(path==='/api/metrics'){
   metricsCalls++;res.statusCode=failMetrics?503:200;
   const data=sample();if(url.searchParams.get('omitTodos')==='1')delete data.todos;
   res.end(JSON.stringify(failMetrics?{error:'Fixture unavailable'}:data));return;
  }
  if(path==='/api/board'){
   const unchanged=url.searchParams.get('todosRevision')===String(boardRev)&&url.searchParams.get('todosToday')===fixtureToday;
   res.end(JSON.stringify({...(unchanged?{todosUnchanged:true}:{todos:makeBoardTodos()}),conversations:sampleConversations,conversationsAvailable:true,capabilities:{canList:true,canCreate:true,canDispatch:true},currentConversationId:id}));return;
  }
  let text='';for await(const chunk of req)text+=chunk;
  const body=text?JSON.parse(text):{};
  if(path==='/api/preferences'){if(req.method==='POST')prefs={...prefs,...body,revision:prefs.revision+1};res.end(JSON.stringify(prefs));return;}
  if(path==='/api/todos'){
   boardRev++;
   if(body.action==='setCoordinator'){boardCoordinator={conversationId:body.conversationId,title:body.title||'',updatedAt:new Date().toISOString()};boardEvents.unshift({id:'ev'+boardRev,type:'coordinator',toConversationId:body.conversationId,toTitle:body.title||'',message:'Set coordinator',at:new Date().toISOString()});}
   else if(body.action==='add'){boardItems.unshift({id:'t'+boardRev,title:body.title,done:false,status:'todo',priority:body.priority||'normal',tier:body.tier||null,verifyCmd:body.verifyCmd||'',maxRetries:3,retryCount:0,lastVerify:null,group:body.group||'',note:'',dueDate:body.dueDate||null,source:'manual',assigneeConversationId:body.assigneeConversationId||null,assigneeTitle:body.assigneeTitle||'',dispatchedAt:null,dispatchCount:0,reports:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),completedAt:null});}
   else if(body.action==='update'){const it=boardItems.find(x=>x.id===body.id);if(it){if(body.title)it.title=body.title;if(Object.hasOwn(body,'tier'))it.tier=body.tier;if(Object.hasOwn(body,'verifyCmd'))it.verifyCmd=body.verifyCmd||'';if(Object.hasOwn(body,'dueDate'))it.dueDate=body.dueDate;}}
   else if(body.action==='setDueDate'){const it=boardItems.find(x=>x.id===body.id);if(it)it.dueDate=body.dueDate||null;}
   else if(body.action==='rescheduleOverdue'){const ids=Array.isArray(body.ids)?new Set(body.ids):null;for(const it of boardItems){if(!it.done&&it.dueDate&&it.dueDate<fixtureToday&&(!ids||ids.has(it.id)))it.dueDate=body.targetDate||fixtureToday;}}
   else if(body.action==='assign'){const it=boardItems.find(x=>x.id===body.id);if(it){it.assigneeConversationId=body.assigneeConversationId||null;it.assigneeTitle=body.assigneeTitle||'';}}
   else if(body.action==='setStatus'){const it=boardItems.find(x=>x.id===body.id);if(it){it.status=body.status;it.done=body.status==='done';}}
   else if(body.action==='delete'){const idx=boardItems.findIndex(x=>x.id===body.id);if(idx>=0){const [rm]=boardItems.splice(idx,1);boardTrash.unshift({...rm,deletedAt:new Date().toISOString()});}}
   else if(body.action==='restore'){const idx=boardTrash.findIndex(x=>x.id===body.id);if(idx>=0){const [rs]=boardTrash.splice(idx,1);delete rs.deletedAt;boardItems.unshift(rs);}}
   else if(body.action==='purge'){boardTrash=boardTrash.filter(x=>x.id!==body.id);}
   else if(body.action==='emptyTrash'){boardTrash=[];}
   res.end(JSON.stringify(makeBoardTodos()));return;
  }
  if(path==='/api/board/dispatch'){
   dispatchCalls.push(body);boardRev++;
   const it=boardItems.find(x=>x.id===body.todoId);
   if(it){it.assigneeConversationId=body.targetConversationId||workerId;it.assigneeTitle='Ops Worker Chat';it.status='in_progress';it.dispatchCount=(it.dispatchCount||0)+1;it.dispatchedAt=new Date().toISOString();boardEvents.unshift({id:'ev'+boardRev,type:'dispatch',todoId:it.id,todoTitle:it.title,toConversationId:it.assigneeConversationId,toTitle:it.assigneeTitle,status:'in_progress',message:body.instruction||'Dispatched',at:new Date().toISOString()});}
   res.end(JSON.stringify({ok:true,todoId:body.todoId,conversationId:workerId,conversationTitle:'Ops Worker Chat',todos:makeBoardTodos(),conversations:sampleConversations}));return;
  }
  if(path==='/api/board/dispatch-auto'){
   boardRev++;let cnt=0;
   for(const it of boardItems){if(!it.done&&(it.status||'todo')==='todo'&&!it.assigneeConversationId&&it.tier==='auto'){it.assigneeConversationId=workerId;it.assigneeTitle='Ops Worker Chat';it.status='in_progress';it.dispatchCount=1;it.dispatchedAt=new Date().toISOString();cnt++;}}
   res.end(JSON.stringify({ok:true,dispatchedCount:cnt,todos:makeBoardTodos(),conversations:sampleConversations}));return;
  }
  if(path==='/api/board/accept'){
   boardRev++;const it=boardItems.find(x=>x.id===body.todoId);if(it){it.status='done';it.done=true;it.completedAt=new Date().toISOString();boardEvents.unshift({id:'ev'+boardRev,type:'accept',todoId:it.id,todoTitle:it.title,status:'done',message:'Accepted',at:new Date().toISOString()});}
   res.end(JSON.stringify({ok:true,todoId:body.todoId,archived:true,todos:makeBoardTodos(),conversations:sampleConversations}));return;
  }
  if(path==='/api/board/report'||path==='/api/board/digest'){res.end(JSON.stringify({ok:true,notified:true,todos:makeBoardTodos()}));return;}
 }
 if(path==='/app.js'){res.setHeader('Content-Type','application/javascript');res.end(url.searchParams.has('v')?code:'throw new Error("Fixture stale unversioned script");');return;}
 if(path==='/styles.css'){res.setHeader('Content-Type','text/css');res.end(url.searchParams.has('v')?await readFile(join(repo,'sidecars/panel/styles.css')):'');return;}
 if(path==='/theme.css'){res.setHeader('Content-Type','text/css');res.end(createTheme().css(':root'));return;}
 if(path==='/preload.js'){res.setHeader('Content-Type','application/javascript');res.end(url.searchParams.has('sdk')?`window.__jumped=[];window.__tabTitles=[];window.sidecar={conversationId:${JSON.stringify(id)},fetch:(p,init)=>fetch(${JSON.stringify(base)}+p,init),ui:{toggleConversation:(cid)=>window.__jumped.push(cid),setTabTitle:(t)=>window.__tabTitles.push(t)}};document.addEventListener('DOMContentLoaded',()=>document.body.style.background='#fafafa');`:'');return;}
 if(path==='/frame'){
  const inner=html.replace('<head>',`<head><base href="${base}/">`).replace('/preload.js','/preload.js?sdk');
  res.setHeader('Content-Type','text/html');res.end(`<iframe title="Dashboard sidecar" style="width:420px;height:700px;border:0" sandbox="allow-scripts" srcdoc="${inner.replaceAll('&','&amp;').replaceAll('"','&quot;')}"></iframe>`);return;
 }
 if(path==='/'){
  let content=url.searchParams.has('sync')?html.replace('<script defer src=','<script src='):html;
  if(preview){const light=url.searchParams.get('theme')==='light';content=content.replace('</head>',`<style>:root{--background:${light?'#f5f6f8':'#16181c'};--foreground:${light?'#242830':'#e2e4e8'}}.preview-note{position:fixed;top:12px;left:16px;font:12px sans-serif;color:${light?'#606978':'#9ca5b4'}}.preview-note a{color:inherit}</style></head>`).replace('<body>',`<body><aside class="preview-note">侧栏本地预览 · 示例数据 · <a href="/?theme=dark">Dark</a> / <a href="/?theme=light">Light</a></aside>`);}
  res.setHeader('Content-Type','text/html');res.end(content);return;
 }
 res.writeHead(404);res.end();
});
await new Promise(r=>server.listen(preview?17913:0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
if(preview){console.log('Side panel preview: '+base);await new Promise(()=>{});}
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE?pathToFileURL(process.env.PLAYWRIGHT_MODULE).href:'playwright');
const browser=await chromium.launch(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL,headless:true}:(process.platform==='win32'&&!process.env.CI?{channel:'msedge',headless:true}:{headless:true}));
try{
 for(const mode of ['deferred','early-classic','opaque-iframe']){
  prefs={language:'en',revision:1};rate=38.7;boardRev=1;boardItems=[];boardTrash=[];boardEvents=[];boardCoordinator={conversationId:null,title:'',updatedAt:null};dispatchCalls=[];
  const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+(mode==='opaque-iframe'?'/frame':mode==='early-classic'?'/?sync':''));
  const view=mode==='opaque-iframe'?page.frameLocator('iframe'):page;
  // Default view is Shared Blackboard with live compact metrics strip
  await view.locator('#mini-tps').filter({hasText:'38.7'}).waitFor();
  assert.equal(await view.locator('#board-view').isVisible(),true,'Default view opens on Shared Blackboard');
  assert.equal(await view.locator('#mini-cache').textContent(),'75.0%');
  assert.equal(await view.locator('#mini-context').textContent(),'20%');

  // Exercise Shared Blackboard workflow: pin coordinator, daily rollover suggestion, add task, assign, dispatch, jump, activity feed
  if(mode==='opaque-iframe'){
   await view.locator('#coord-pin-btn').click();
   await view.locator('#coord-title-btn').filter({hasText:'20261202【总控】'}).waitFor();
   await view.locator('#coord-suggest-btn').filter({hasText:'20261203【总控】'}).click();
   await view.locator('#coord-title-btn').filter({hasText:'20261203【总控】'}).waitFor();
  }
  await view.locator('#board-title-input').fill('Check PR66 deployment');
  await view.locator('#board-assignee-input').selectOption(workerId);
  await view.locator('#board-add-btn').click();
  await view.locator('.board-card-title').filter({hasText:'Check PR66 deployment'}).waitFor();

  // Exercise Week View + Overdue escalation, 1-click reschedule to today, search, zombie-group exclusion & move-tomorrow
  boardRev++;
  boardItems.push({id:'done_z1',title:'Archived legacy item',done:true,status:'done',priority:'low',group:'ZombieGroup',note:'',dueDate:'2026-12-01',source:'manual',assigneeConversationId:null,assigneeTitle:'',dispatchedAt:null,dispatchCount:0,reports:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),completedAt:new Date().toISOString()});
  boardItems.unshift({id:'ov1',title:'Overdue audit task',done:false,status:'todo',priority:'high',group:'Ops',note:'',dueDate:'2026-12-01',source:'manual',assigneeConversationId:null,assigneeTitle:'',dispatchedAt:null,dispatchCount:0,reports:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),completedAt:null});
  await view.locator('#refresh-button').click();
  await view.locator('#board-overdue-box .board-card.is-overdue').waitFor();
  const groupTexts=await view.locator('#board-group-bar button').allTextContents();
  assert.equal(groupTexts.some(g=>g.includes('ZombieGroup')),false,'Completed-only group must not clutter active group pills');
  assert.equal(groupTexts.some(g=>g.includes('Ops (1)')),true,'Active group pill displays open count');
  await view.locator('[data-board-action="reschedule-all-overdue"]').click();
  await view.locator('#board-overdue-box').waitFor({state:'detached'});

  // Exercise instant search & clear
  await view.locator('#board-search-input').fill('Overdue audit');
  assert.equal(await view.locator('.board-card').count(),1);
  await view.locator('#board-search-clear').click();
  assert.equal(await view.locator('.board-card').count(),2);

  // Exercise 1-click move-tomorrow on ov1
  await view.locator('.board-card[data-todo-id="ov1"] [data-card-action="move-tomorrow"]').click();
  await view.locator('.board-card[data-todo-id="ov1"]').waitFor({state:'detached'});
  assert.equal(boardItems.find(x=>x.id==='ov1').dueDate,'2026-12-04');

  await view.locator('#scope-week-btn').click();
  await view.locator('.day-group-head').first().waitFor();
  await view.locator('#week-today-btn').click();
  await view.locator('#scope-day-btn').click();

  if(mode==='deferred'){
   const refresh=async()=>{
    const response=page.waitForResponse(r=>r.url().includes('/api/board?')&&r.url().includes('force=1'),{timeout:6000});
    await view.locator('#refresh-button').click();
    const data=await (await response).json();
    await view.locator('#refresh-button[aria-busy="false"]').waitFor();
    return data;
   };
   for(const [kind,selector] of [['edit','#board-edit-title'],['report','#board-report-msg'],['dispatch','#board-dispatch-instruction']]){
    await view.locator('[data-card-action="'+kind+'"]').click();
    const input=view.locator(selector);
    await input.fill('keep this draft');
    await input.evaluate(el=>el.setSelectionRange(2,6));
    const assignee=view.locator('[data-card-assignee]');
    for(const target of [dailyCoordId,workerId]){
     await assignee.selectOption(target);
     await assignee.locator('option[value="'+target+'"][selected]').waitFor({state:'attached',timeout:3000});
     assert.deepEqual(await input.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd]),['keep this draft',2,6],kind+' draft after assignment');
    }
    if(kind==='dispatch'){
     boardItems.find(it=>it.id.startsWith('t')).assigneeConversationId=dailyCoordId;
     boardRev++;
    }
    const data=await refresh();
    assert.deepEqual(await input.evaluate(el=>[el.value,el.selectionStart,el.selectionEnd]),['keep this draft',2,6]);
    if(kind==='dispatch'){
     assert.equal(await view.locator('[data-card-assignee]').inputValue(),workerId);
     await view.locator('[data-card-action="confirm-dispatch"]').click();
     await view.locator('#board-banner.error').filter({hasText:/changed/i}).waitFor({timeout:3000});
     assert.equal(dispatchCalls.length,0,'a stale drawer must never dispatch to a different conversation');
     assert.equal(await input.inputValue(),'keep this draft');
    }else assert.equal(data.todosUnchanged,true);
    await view.locator('[data-drawer] [data-card-action="cancel-drawer"]').first().click();
   }
   await view.locator('[data-card-assignee]').selectOption(workerId);
   await view.locator('[data-card-assignee] option[value="'+workerId+'"][selected]').waitFor({state:'attached'});
   let release;
   const held=new Promise(resolve=>{release=resolve;});
   await page.route('**/api/board?*',async route=>{await held;await route.continue();},{times:1});
   rate=42.2;
   const pending=refresh();
   try{
    await view.locator('#mini-tps').filter({hasText:'42.2'}).waitFor({timeout:3000});
    await view.locator('#refresh-button[aria-busy="false"]').waitFor({timeout:1500});
   }
   finally{release();await pending;}
   rate=38.7;await refresh();
  }

  await view.locator('.board-card[data-todo-id^="t"] [data-card-action="dispatch"]').first().click();
  await view.locator('#board-dispatch-instruction').fill('Run dry-run twice');
  await view.locator('[data-card-action="confirm-dispatch"]').click();
  await view.locator('.board-card.status-in_progress').waitFor();
  assert.equal(dispatchCalls.length,1);
  assert.equal(dispatchCalls[0].expectedAssignee,workerId);
  assert.equal(dispatchCalls[0].expectedStatus,'todo');
  assert.equal(dispatchCalls[0].expectedUpdatedAt,boardItems.find(it=>it.id.startsWith('t')).updatedAt);
  if(mode==='opaque-iframe'){
   await view.locator('.board-card.status-in_progress [data-card-action="jump"]').click();
   assert.deepEqual(await view.locator('html').evaluate(()=>window.__jumped),[workerId]);
   const tabTitles=await view.locator('html').evaluate(()=>window.__tabTitles);
   assert.ok(tabTitles.some(t=>typeof t==='string'&&t.includes('Pulse')),`Expected live setTabTitle calls, got ${JSON.stringify(tabTitles)}`);
  }
  await view.locator('#board-sub-feed').click();
  await view.locator('.feed-item').first().waitFor();

  // Exercise v0.14.0 Autonomy Tier, 1-click Auto Dispatch, and Review Accept-Archive flow
  await view.locator('#board-sub-tasks').click();
  await view.locator('#board-title-input').fill('Auto verify lint');
  await view.locator('#board-tier-input').selectOption('auto');
  await view.locator('#board-assignee-input').selectOption('');
  await view.locator('#board-add-btn').click();
  await view.locator('#board-dispatch-auto-btn').waitFor();
  await view.locator('#board-dispatch-auto-btn').click();
  await view.locator('#board-dispatch-auto-btn').waitFor({state:'hidden'});
  const autoItem=boardItems.find(x=>x.title==='Auto verify lint');
  assert.equal(autoItem.status,'in_progress');
  autoItem.status='review';boardRev++;
  await view.locator('#refresh-button').click();
  await view.locator(`.board-card[data-todo-id="${autoItem.id}"] [data-card-action="accept"]`).click();
  assert.equal(autoItem.done,true);

  // Exercise v0.14.1 Logical Delete, 1-click Undo Toast, and Trash View Restore
  const activeCardId=boardItems.find(x=>!x.done&&x.dueDate===fixtureToday).id;
  await view.locator(`.board-card[data-todo-id="${activeCardId}"] [data-card-action="delete"]`).click();
  assert.equal(boardTrash.length,1);
  await view.locator('#board-banner .banner-undo-btn').click();
  await view.locator(`.board-card[data-todo-id="${activeCardId}"]`).waitFor();
  assert.equal(boardTrash.length,0);
  await view.locator(`.board-card[data-todo-id="${activeCardId}"] [data-card-action="delete"]`).click();
  await view.locator('#bf-trash').click();
  await view.locator(`.board-card.is-trashed[data-todo-id="${activeCardId}"] [data-card-action="restore"]`).click();
  await view.locator(`.board-card[data-todo-id="${activeCardId}"]`).waitFor();
  assert.equal(boardTrash.length,0);

  // Switch to Detailed Metrics view and verify all existing metric cards & language switches
  await view.locator('#view-metrics-btn').click();
  assert.equal(await view.locator('#metrics-view').isVisible(),true);
  await view.locator('#strip-context').filter({hasText:'20%'}).waitFor();
  assert.equal(await view.locator('#context-tokens').textContent(),'20K / 100K tok');
  await view.locator('#strip-tps').filter({hasText:'38.7'}).waitFor();
  assert.deepEqual(await view.locator('.metric-label span').allTextContents(),['Speed','Cache','Context']);
  assert.equal(await view.locator('#strip-cache').textContent(),'75.0%');assert.equal(await view.locator('#strip-context').textContent(),'20%');
  assert.equal(await view.locator('#five-balance').textContent(),'80.0%');assert.equal(await view.locator('#week-balance').textContent(),'75.0%');
  const frame=()=>view.locator('.widget').evaluate(e=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};});
  const initialFrame=await frame();assert.equal(await view.locator('#speed-card').isVisible(),true);
  for(const name of ['cache','context','speed']){
   await view.locator(`[data-card=${name}]`).click();assert.equal(await view.locator(`#${name}-card`).isVisible(),true);
   assert.deepEqual(await frame(),initialFrame,'Metric selection must preserve the outer frame');
  }
  await view.locator('#language-toggle').click();await view.locator('[data-language-menu] [data-language="zh-CN"]').click();await view.locator('#language-toggle').filter({hasText:'中'}).waitFor();
  assert.deepEqual(await view.locator('.metric-label span').allTextContents(),['速度','缓存','上下文']);
  await view.locator('#view-board-btn').click();
  await view.locator('#board-sub-tasks').click();
  await mkdir(join(repo,'.data/sidebar-design'),{recursive:true});
  await page.screenshot({path:join(repo,`.data/sidebar-design/${mode}-board-zh.png`)});
  rate=51.2;await view.locator('#refresh-button').click();await view.locator('#mini-tps').filter({hasText:'51.2'}).waitFor();
  results.push({mode,board:true,metrics:true,language:true,manualRefresh:true});await page.close();
 }
 for(const width of [280,360,440]){
  const page=await browser.newPage({viewport:{width,height:800}});page.on('pageerror',e=>errors.push(e.message));prefs={language:'zh-CN',revision:1};
  await page.goto(base);await page.locator('#mini-tps').filter({hasText:'51.2'}).waitFor();
  const size=()=>page.locator('.widget').evaluate(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height,overflow:e.scrollWidth>e.clientWidth}));const initial=await size();assert.equal(initial.overflow,false);
  await page.screenshot({path:join(repo,`.data/sidebar-design/board-width-${width}.png`)});await page.close();
 }
 assert.deepEqual(errors,[]);
 assert.equal(requests.some(p=>['/format.mjs','/i18n.js','/theme.js'].includes(p)),false);
 console.log(JSON.stringify({checks:results,moduleRequests:0,pageErrors:errors}));
}finally{await browser.close();await new Promise(r=>server.close(r));}

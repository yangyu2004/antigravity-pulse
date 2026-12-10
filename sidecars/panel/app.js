import { percent, rate, count, elapsed, countdown, resetDate } from './format.mjs';
import { createI18n } from './i18n.js';
import { createTheme } from './theme.js';
function initPanel(){
if(!document.querySelector('.widget')||window.__agPulsePanelInstalled)return;
window.__agPulsePanelInstalled=true;
const theme=createTheme();
let themeController=theme.attach(document.documentElement);
window.addEventListener('pagehide',()=>themeController.dispose());
window.addEventListener('pageshow',event=>{if(event.persisted)themeController=theme.attach(document.documentElement);});
const localGet=key=>{try{return localStorage.getItem(key);}catch{return null;}};
const localSet=(key,value)=>{try{localStorage.setItem(key,value);}catch{}};
const language=createI18n(localGet('ag-pulse-language'));
const t=language.t;

const $ = id => document.getElementById(id);
const text=(id,value)=>{const element=$(id);if(element&&element.textContent!==String(value))element.textContent=String(value);};
const hidden=(id,value)=>{const element=$(id);if(element&&element.hidden!==value)element.hidden=value;};
const compact=n=>typeof n!=='number'||!Number.isFinite(n)?'—':n>=1e9?`${(n/1e9).toFixed(1).replace(/\.0$/,'')}B`:n>=1e6?`${(n/1e6).toFixed(1).replace(/\.0$/,'')}M`:n>=1e3?`${(n/1e3).toFixed(1).replace(/\.0$/,'')}K`:String(n);
const escHtml=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const GUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE=/^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_STATUSES=['todo','in_progress','review','blocked','done'];

const chips = [...document.querySelectorAll('[data-card]')];
const viewBtns = [...document.querySelectorAll('[data-view]')];
const host = window.sidecar;
if (!host) document.body.classList.add('standalone');
const transport = () => (host?.fetch ? host.fetch.bind(host) : fetch);
const currentConvId = () => {
  const id = host?.conversationId || new URLSearchParams(location.search).get('conversationId') || '';
  return GUID_RE.test(id) ? id.toLowerCase() : null;
};

let snapshot = null, selectedGroup = localGet('ag-pulse-group'), group = null;
let pending = false, timer = null, serverOffset = 0, lastExpiredRefresh = 0;
let selectedCard = 'speed', cardMotion = null;
let activeView = new URLSearchParams(location.search).get('view') === 'metrics' ? 'metrics' : 'board';
let refreshRequest = null, manualRequest = null;

// Local calendar date helpers (strictly local TZ, never UTC date slicing)
function localTodayStr(){
  const dt=new Date(Date.now()+serverOffset);
  return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
}
function parseDateUtcMs(str){
  const m=typeof str==='string'?str.match(DATE_RE):null;
  if(!m)return null;
  return Date.UTC(Number(m[1]),Number(m[2])-1,Number(m[3]));
}
function formatUtcMs(ms){
  const d=new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
}
function addCalendarDays(dateStr,delta){
  const ms=parseDateUtcMs(dateStr);
  return ms===null?dateStr:formatUtcMs(ms+delta*86400000);
}
function diffCalendarDays(fromStr,toStr){
  const a=parseDateUtcMs(fromStr),b=parseDateUtcMs(toStr);
  return a===null||b===null?null:Math.round((b-a)/86400000);
}
function mondayOfWeek(dateStr){
  const ms=parseDateUtcMs(dateStr);
  if(ms===null)return dateStr;
  const offset=(new Date(ms).getUTCDay()+6)%7;
  return formatUtcMs(ms-offset*86400000);
}
function weekdayIndex(dateStr){
  const ms=parseDateUtcMs(dateStr);
  return ms===null?0:(new Date(ms).getUTCDay()+6)%7;
}
function shortDateMd(dateStr,todayStr){
  const m=typeof dateStr==='string'?dateStr.match(DATE_RE):null;
  if(!m)return '';
  const sameYear=typeof todayStr==='string'&&todayStr.slice(0,4)===m[1];
  return sameYear?`${m[2]}/${m[3]}`:`${m[1]}/${m[2]}/${m[3]}`;
}
function dayNumLabel(dateStr){
  const m=typeof dateStr==='string'?dateStr.match(DATE_RE):null;
  return m?String(Number(m[3])):'';
}
function weekdayNames(){
  const list=String(t('weekDaysShort')||'').split(',').map(s=>s.trim()).filter(Boolean);
  return list.length===7?list:['Mo','Tu','We','Th','Fr','Sa','Su'];
}
function formatDayTitle(dateStr,todayStr){
  const wd=weekdayNames()[weekdayIndex(dateStr)]||'';
  const wdPrefix=language.language==='en'?wd:(language.language==='zh-TW'?`週${wd}`:`周${wd}`);
  const md=shortDateMd(dateStr,todayStr);
  if(dateStr===todayStr)return `${t('dueToday')} · ${md} ${wdPrefix}`;
  if(dateStr===addCalendarDays(todayStr,1))return `${t('dueTomorrow')} · ${md} ${wdPrefix}`;
  if(dateStr===addCalendarDays(todayStr,-1))return `${t('dueYesterday')} · ${md} ${wdPrefix}`;
  return `${md} ${wdPrefix}`;
}
function effectiveToday(){
  return typeof boardTodos?.today==='string'&&DATE_RE.test(boardTodos.today)?boardTodos.today:localTodayStr();
}

// Shared blackboard state
let boardTodos = null;
let latestTodoRev = -1;
let conversations = [];
let conversationsAvailable = false;
let boardSub = 'tasks'; // 'tasks' | 'feed'
let statusFilter = 'open'; // 'open' | 'todo' | 'in_progress' | 'review' | 'blocked' | 'done'
let groupFilter = 'all'; // 'all' | 'group:<name>'
let searchQuery = '';
let lastSeenToday = localTodayStr();
const savedScope = localGet('ag-pulse-board-scope');
let dateScope = ['day','week','unscheduled','all'].includes(savedScope) ? savedScope : 'day';
let selectedDate = lastSeenToday;
let weekMonday = mondayOfWeek(lastSeenToday);
let composeDueTouched = false;
let draftPriority = 'normal';
let editingId = null;
let dispatchingId = null;
let dispatchSpawnMode = false;
let reportingId = null;
let expandedReports = new Set();
let boardBusy = false;
let boardBannerTimer = null;
let lastBoardSig = '';
let lastWeekSig = '';
let lastFeedSig = '';
let lastHostTabTitle = undefined;

const preferenceRequest=async(input)=>{
  const response=await transport()('/api/preferences',input?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)}:{cache:'no-store'});
  if(!response.ok)throw new Error('Preferences unavailable');return response.json();
};
const connectPreferences=()=>language.connectPreferences({read:()=>preferenceRequest(),write:preferenceRequest,
  cache:value=>localSet('ag-pulse-language',value),changed:()=>{localize();render();renderBoard(true);updateCountdowns();}});
let languagePicker=null;
let preferences=connectPreferences();

function showBanner(msg, isError = false, autoClearMs = 3200){
  const el=$('board-banner');
  if(!el)return;
  clearTimeout(boardBannerTimer);boardBannerTimer=null;
  if(!msg){el.hidden=true;el.textContent='';el.classList.remove('error');return;}
  el.textContent=msg;
  el.classList.toggle('error',Boolean(isError));
  el.hidden=false;
  if(autoClearMs>0){
    boardBannerTimer=setTimeout(()=>{boardBannerTimer=null;el.hidden=true;el.textContent='';el.classList.remove('error');},autoClearMs);
  }
}

function statusLabel(st){
  if(st==='in_progress')return t('boardStatusInProgress');
  if(st==='review')return t('boardStatusReview');
  if(st==='blocked')return t('boardStatusBlocked');
  if(st==='done')return t('boardStatusDone');
  return t('boardStatusTodo');
}

function priorityLabel(p){
  return p==='high'?t('todoPriorityHigh'):(p==='low'?t('todoPriorityLow'):t('todoPriorityNormal'));
}

function relTime(iso){
  if(!iso)return '';
  const ts=Date.parse(iso);
  if(!Number.isFinite(ts))return '';
  const sec=Math.max(0,Math.floor((Date.now()+serverOffset-ts)/1000));
  const en=language.language==='en',tw=language.language==='zh-TW';
  if(sec<60)return en?`${sec}s ago`:`${sec}秒前`;
  const min=Math.floor(sec/60);
  if(min<60)return en?`${min}m ago`:(tw?`${min}分鐘前`:`${min}分钟前`);
  const hr=Math.floor(min/60);
  if(hr<24)return en?`${hr}h ago`:(tw?`${hr}小時前`:`${hr}小时前`);
  return new Date(ts).toLocaleDateString(language.language,{month:'numeric',day:'numeric'});
}

function openConversation(convId){
  const id=typeof convId==='string'&&GUID_RE.test(convId.trim())?convId.trim().toLowerCase():null;
  if(!id)return;
  if(host?.ui?.toggleConversation){
    host.ui.toggleConversation(id);
  }else{
    showBanner(t('boardStandaloneJump'),false,3000);
  }
}

function showView(name){
  if(!['board','metrics'].includes(name))return;
  activeView=name;
  for(const btn of viewBtns){
    const on=btn.dataset.view===name;
    btn.setAttribute('aria-selected',String(on));
  }
  hidden('board-view',name!=='board');
  hidden('metrics-view',name!=='metrics');
  hidden('compact-metrics',name==='metrics');
}
for(const btn of viewBtns){
  btn.addEventListener('click',()=>showView(btn.dataset.view));
}
for(const mini of document.querySelectorAll('[data-open-metric]')){
  mini.addEventListener('click',()=>{showView('metrics');showCard(mini.dataset.openMetric,true);});
}

function showCard(name,animate=false) {
  if(!['speed','cache','context'].includes(name))return;
  const changed=selectedCard!==name;selectedCard=name;
  cardMotion?.cancel();cardMotion=null;
  for (const chip of chips){const selected=chip.dataset.card===name;chip.setAttribute('aria-selected',String(selected));chip.tabIndex=selected?0:-1;}
  for (const nameKey of ['speed','cache','context']) $(`${nameKey}-card`).hidden = name !== nameKey;
  if(changed&&animate&&!matchMedia('(prefers-reduced-motion: reduce)').matches)cardMotion=$(`${name}-card`).animate([{opacity:.6,transform:'translateY(4px)'},{opacity:1,transform:'translateY(0)'}],{duration:160,easing:'cubic-bezier(.23,1,.32,1)'});
}
for (const chip of chips) {
  chip.addEventListener('click', event => showCard(chip.dataset.card,event.detail>0));
  chip.addEventListener('keydown',event=>{
    const current=chips.indexOf(chip);let next;
    if(event.key==='ArrowRight')next=(current+1)%chips.length;else if(event.key==='ArrowLeft')next=(current+chips.length-1)%chips.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=chips.length-1;else return;
    event.preventDefault();showCard(chips[next].dataset.card);chips[next].focus();
  });
}

function syncDraftPriorityButton(){
  const btn=$('board-prio-btn');
  if(!btn)return;
  btn.dataset.priority=draftPriority;
  btn.textContent=priorityLabel(draftPriority);
  btn.title=t('todoPriorityToggle',{level:priorityLabel(draftPriority)});
}

function localize(){
  document.documentElement.lang=language.language;
  for(const e of document.querySelectorAll('[data-i18n]')){
    if(e.id==='coord-title-btn'&&boardTodos?.coordinator?.conversationId)continue;
    const value=t(e.dataset.i18n);if(e.textContent!==value)e.textContent=value;
  }
  for(const e of document.querySelectorAll('[data-i18n-aria]')){const value=t(e.dataset.i18nAria);if(e.getAttribute('aria-label')!==value)e.setAttribute('aria-label',value);}
  for(const e of document.querySelectorAll('[data-i18n-aria][title]')){const value=t(e.dataset.i18nAria);if(e.title!==value)e.title=value;}
  for(const e of document.querySelectorAll('[data-i18n-placeholder]')){const value=t(e.dataset.i18nPlaceholder);if(e.placeholder!==value)e.placeholder=value;}
  languagePicker?.update();$('language-toggle').dataset.saveFailed=String(preferences.error);if(preferences.error)$('language-toggle').title+=' · '+t('languageSaveFailed');
  syncDraftPriorityButton();
  lastBoardSig='';lastWeekSig='';lastFeedSig='';lastHostTabTitle=undefined;
  if($('board-assignee-input'))$('board-assignee-input').dataset.sig='';
  if($('coord-select'))$('coord-select').dataset.sig='';
}

function chooseGroup(groups, speed) {
  if (selectedGroup && groups.some(g => g.id === selectedGroup)) return groups.find(g => g.id === selectedGroup);
  const model = String(speed?.model || '').toLowerCase();
  return groups.find(g => /gemini/.test(model) ? /gemini/i.test(g.id) : /claude|gpt/.test(model) ? /3p|claude|gpt/i.test(g.id) : false) || groups[0] || null;
}
function groupLabel(value) {
  return /gemini/i.test(value.name) ? 'Gemini' : /claude|gpt/i.test(value.name) ? 'Claude / GPT' : value.name;
}

function renderQuota(windowKey, prefix) {
  const bucket = group?.windows?.[windowKey];
  const remaining = bucket?.remaining;
  $(`${prefix}-balance`).textContent = percent(remaining);
  const fill = $(`${prefix}-fill`), track = $(`${prefix}-track`);
  fill.style.width = typeof remaining === 'number' ? `${remaining * 100}%` : '0%';
  fill.style.background = remaining !== null && remaining < .05 ? 'var(--pulse-danger)' : remaining !== null && remaining < .2 ? 'var(--pulse-warning)' : '';
  if (typeof remaining === 'number') { track.setAttribute('aria-valuenow', String(remaining * 100)); track.setAttribute('aria-valuemin','0'); track.setAttribute('aria-valuemax','100'); }
  else track.removeAttribute('aria-valuenow');
  $(`${prefix}-reset`).textContent = language.resetDate(bucket?.resetAt);
  $(`${prefix}-note`).textContent = !bucket?.available ? t('noQuota') : bucket.disabled ? t('disabledQuota') : remaining === null ? t('noFraction') : t('sharedQuota')+' '+t('quotaSource');
}

function render() {
  if (!snapshot) return;
  const groups = snapshot.groups || [], speed = snapshot.speed;
  group = chooseGroup(groups, speed);
  const optionsKey = groups.map(g => g.id).join('|');
  const select = $('quota-group');
  if (select.dataset.options !== optionsKey) {
    select.replaceChildren(...(groups.length ? groups.map(g => new Option(groupLabel(g),g.id)) : [new Option(t('unavailableQuota'),'')]));
    select.dataset.options = optionsKey;
  }
  if (group) select.value = group.id;
  for (const element of document.querySelectorAll('.group-name')) element.textContent = group ? groupLabel(group) : '—';
  renderQuota('5h','five'); renderQuota('weekly','week');
  const tpsText = rate(speed?.tps);
  $('strip-tps').textContent = tpsText;
  text('mini-tps', tpsText);
  $('speed-tab').title=tpsText+' tok/s';
  $('session-tps').textContent = tpsText;
  $('latest-tps').textContent = speed?.latestRateStatus==='unreliable'?t('timingUnreliable'):speed?.latestRateStatus==='legacy'?t('ratePending'):(typeof speed?.latestTps==='number'&&Number.isFinite(speed.latestTps)?`${rate(speed.latestTps)} tok/s`:'—');
  $('request-count').textContent = t('sampleCount',{n:speed?.measuredRequests??0});
  $('session-steps').textContent = speed ? t('rounds',{rounds:speed.rounds,steps:speed.steps}) : '';
  $('strip-model').textContent = speed?.model || t('waitingRequest');
  $('strip-model').title=$('strip-model').textContent;
  $('model-time').textContent = language.elapsed(speed?.modelSeconds);
  $('tool-time').textContent = language.elapsed(speed?.toolSeconds);
  $('ttft').textContent = language.elapsed(speed?.ttftSeconds);
  $('token-detail').textContent = speed?.counts ? `${count(speed.counts.responseOutput)} / ${count(speed.counts.thinkingOutput)} tok` : '—';
  const savedNote=speed?.restoredFromHistory?' '+t('savedStats',{time:speed.savedAt?language.resetDate(speed.savedAt):'—'}):'';
  const saveWarning=snapshot.persistenceError?' '+t('saveFailed'):'';
  $('speed-basis').textContent = language.rateNote(speed)+savedNote+saveWarning;
  const taskUsage=Number.isSafeInteger(speed?.taskUsage?.subagents)&&speed.taskUsage.subagents>0?speed.taskUsage:null;
  const usage=taskUsage||speed,cache=usage?.cache;
  const context=speed?.context,hasCapacity=typeof context?.usedFraction==='number';
  const ctxPctText=hasCapacity?`${Math.round(context.usedFraction*100)}%`:'—';
  $('strip-context').textContent=ctxPctText;
  text('mini-context', ctxPctText);
  $('strip-context-size').textContent=context?`${compact(context.usedTokens)} / ${context.maxTokens===null?'—':compact(context.maxTokens)}`:'—';
  $('context-tab').title=context?t('contextTokens',{used:count(context.usedTokens),max:context.maxTokens===null?'—':count(context.maxTokens)}):t('contextUnknown');
  $('context-summary').textContent=hasCapacity?t('contextUsed',{used:Math.round(context.usedFraction*100),remaining:Math.round(context.remainingFraction*100)}):t('contextUnknown');
  $('context-tokens').textContent=context?t('contextTokens',{used:compact(context.usedTokens),max:context.maxTokens===null?'—':compact(context.maxTokens)}):'—';
  $('context-model').textContent=context?.model||'—';
  $('context-fill').style.width=hasCapacity?`${Math.min(1,context.usedFraction)*100}%`:'0%';
  $('context-fill').style.background=hasCapacity&&context.usedFraction>=.9?'var(--pulse-danger)':'';
  if(hasCapacity){$('context-track').setAttribute('aria-valuenow',String(Math.min(100,context.usedFraction*100)));$('context-track').setAttribute('aria-valuemin','0');$('context-track').setAttribute('aria-valuemax','100');}else $('context-track').removeAttribute('aria-valuenow');
  const cachePct=percent(cache?.hitRate);
  text('strip-cache',cachePct);text('mini-cache',cachePct);text('cache-rate',cachePct);
  const tokens=usage?.tokens || cache;
  const hasTotal=tokens?.measuredRequests&&Number.isSafeInteger(tokens.totalTokens)&&tokens.totalTokens>=0;
  text('strip-cache-total',hasTotal?`${compact(tokens.totalTokens)} tok`:'— tok');
  const inputCoverage={uncachedTokens:'uncachedRequests',cachedTokens:'cachedRequests',cacheWriteTokens:'cacheWriteRequests'};
  for(const [field,id]of[['cachedTokens','cache-read'],['uncachedTokens','cache-miss'],['cacheWriteTokens','cache-write'],['outputTokens','cache-output']]) {
    const available=field==='outputTokens'?(tokens?.outputAvailable??(tokens?.outputRequests??tokens?.measuredRequests)):(tokens?.[inputCoverage[field]]??tokens?.inputRequests??tokens?.measuredRequests);
    const known=Number.isSafeInteger(tokens?.[field])&&tokens[field]>=0;
    text(id,available&&known?`${count(tokens[field])} tok`:'—');
  }
  text('cache-coverage',hasTotal?`${count(tokens.totalTokens)} tok`:'— tok');
  hidden('cache-write-row',!(tokens?.cacheWriteTokens>0));
  hidden('task-own-row',!taskUsage);hidden('task-subagents-row',!taskUsage);
  text('task-subagents-label',taskUsage?t('taskSubagents',{n:count(taskUsage.subagents)}):'');
  for(const [field,id]of[['ownTokens','task-own'],['subagentTokens','task-subagents']]){
    const value=taskUsage?.[field],known=field!=='subagentTokens'||taskUsage?.loadedSubagents>0;
    text(id,known&&Number.isSafeInteger(value)&&value>=0?`${count(value)} tok`:'—');
  }
  const taskNote=taskUsage?.state==='loading'?t('taskLoading'):taskUsage?.state==='partial'?t('taskPartial'):'';
  text('cache-note',taskNote);hidden('cache-note',!taskNote);
  $('connection-dot').className = `connection-dot ${snapshot.connection}`;
  $('connection-dot').title = t(snapshot.connection === 'live'?'live':snapshot.connection === 'stale'?'stale':'offline');
  const timestamp = snapshot.quotaUpdatedAt ? new Date(snapshot.quotaUpdatedAt).toLocaleTimeString(language.language,{hour12:false}) : null;
  $('health-note').textContent = language.errorMessage(snapshot.error||snapshot.sessionError) || (timestamp ? t('health',{time:timestamp}) : t('firstUpdate'));
  $('health-note').classList.toggle('warning', snapshot.connection !== 'live' || !!snapshot.sessionError);
  const integration = snapshot.integration;
  $('integration-note').textContent = integration && !['mounted','disabled'].includes(integration.state)
    ? t('boardStandaloneInlineNote') : '';
  updateCountdowns();
}

function updateCountdowns() {
  const now = Date.now() + serverOffset;
  for (const [windowKey,prefix] of [['5h','five'],['weekly','week']]) {
    const bucket = group?.windows?.[windowKey];
    $(`${prefix}-countdown`).textContent = language.countdown(bucket?.resetAt,now);
    $(`${prefix}-summary-countdown`).textContent=language.countdown(bucket?.resetAt,now,true);
    const bal=percent(bucket?.remaining);
    $(`${prefix}-summary-balance`).textContent=bal;
    text(`mini-${prefix}`,bal);
    $(`${prefix}-summary-fill`).style.width=typeof bucket?.remaining==='number'?`${Math.min(100,Math.max(0,bucket.remaining*100))}%`:'0%';
    if (bucket?.resetAt && Date.parse(bucket.resetAt) <= now && snapshot?.connection === 'live' && now - lastExpiredRefresh > 30000) {
      lastExpiredRefresh = now; setTimeout(() => refresh(true),0);
    }
  }
}

// === Shared Blackboard API Helpers ===

function applyTodosSnapshot(next){
  if(!next||typeof next!=='object'||!Array.isArray(next.items))return;
  const rev=Number.isSafeInteger(next.revision)?next.revision:0;
  if(rev<latestTodoRev)return;
  latestTodoRev=rev;
  boardTodos=next;
}

async function postJson(path, payload){
  const res=await transport()(path,{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(payload),
  });
  let data=null;
  try{data=await res.json();}catch{}
  if(!res.ok||data?.error)throw new Error(data?.error||t('boardActionFailed'));
  return data;
}

async function runTodoMutation(payload){
  if(boardBusy)return null;
  boardBusy=true;
  const addBtn=$('board-add-btn');
  if(addBtn)addBtn.disabled=true;
  try{
    const next=await postJson('/api/todos',payload);
    applyTodosSnapshot(next);
    renderBoard(true);
    return next;
  }catch(err){
    showBanner(err?.message||t('boardActionFailed'),true,4000);
    renderBoard(true);
    return null;
  }finally{
    boardBusy=false;
    if(addBtn)addBtn.disabled=false;
  }
}

const COORD_TITLE_RE=/【总控】|\bcoordinator\b|^总控[:：\s]|总控$/i;
function prioritizedConversations(){
  return [...conversations].sort((a,b)=>{
    const ca=COORD_TITLE_RE.test(a.title||'')?1:0,cb=COORD_TITLE_RE.test(b.title||'')?1:0;
    if(ca!==cb)return cb-ca;
    const ra=(a.running?2:0)+(a.pinned?1:0),rb=(b.running?2:0)+(b.pinned?1:0);
    if(ra!==rb)return rb-ra;
    return 0;
  });
}

function findSuggestedCoordinator(currentCoordId){
  const candidates=conversations.filter(c=>COORD_TITLE_RE.test(c.title||''));
  if(!candidates.length)return null;
  candidates.sort((a,b)=>{
    const da=(a.title||'').match(/20\d{6}/)?.[0]||'',db=(b.title||'').match(/20\d{6}/)?.[0]||'';
    if(da!==db)return db.localeCompare(da);
    return (Date.parse(b.updateTime||'')||0)-(Date.parse(a.updateTime||'')||0);
  });
  const best=candidates[0];
  if(!best||best.id===currentCoordId)return null;
  if(currentCoordId){
    const cur=conversations.find(c=>c.id===currentCoordId);
    const bestDate=(best.title||'').match(/20\d{6}/)?.[0]||'';
    const curDate=(cur?.title||boardTodos?.coordinator?.title||'').match(/20\d{6}/)?.[0]||'';
    if(curDate&&bestDate&&bestDate<=curDate)return null;
    if(!curDate&&bestDate&&bestDate<effectiveToday().replaceAll('-',''))return null;
  }
  return best;
}

function buildConversationOptionHtml(selectedId, includeNewOption){
  const opts=[`<option value="">${escHtml(t('boardAssignUnassigned'))}</option>`];
  const seen=new Set();
  const runSuffix=` [${t('boardConvRunning')}]`;
  for(const conv of prioritizedConversations()){
    seen.add(conv.id);
    const label=`${conv.title||conv.id.slice(0,8)}${conv.running?runSuffix:''}`;
    opts.push(`<option value="${escHtml(conv.id)}"${selectedId===conv.id?' selected':''}>${escHtml(label)}</option>`);
  }
  if(selectedId&&selectedId!=='__new__'&&!seen.has(selectedId)){
    opts.push(`<option value="${escHtml(selectedId)}" selected>${escHtml(selectedId.slice(0,8))}</option>`);
  }
  if(includeNewOption){
    opts.push(`<option value="__new__"${selectedId==='__new__'?' selected':''}>${escHtml(t('boardAssignNew'))}</option>`);
  }
  return opts.join('');
}

function syncStaticConvSelects(){
  const convSig=`${language.language}|${conversations.map(c=>`${c.id}:${c.running?1:0}:${c.pinned?1:0}:${c.title}`).join('|')}`;
  const assigneeSel=$('board-assignee-input');
  if(assigneeSel&&document.activeElement!==assigneeSel&&assigneeSel.dataset.sig!==convSig){
    const prev=assigneeSel.value;
    assigneeSel.innerHTML=buildConversationOptionHtml(prev,false);
    assigneeSel.dataset.sig=convSig;
  }
  const coordSel=$('coord-select');
  const coordId=boardTodos?.coordinator?.conversationId||'';
  const coordTitle=boardTodos?.coordinator?.title||'';
  const coordSig=`${convSig}|${coordId}|${coordTitle}`;
  if(coordSel&&document.activeElement!==coordSel&&coordSel.dataset.sig!==coordSig){
    const runSuffix=` [${t('boardConvRunning')}]`;
    const opts=[`<option value="">${escHtml(t('boardCoordinatorUnset'))}</option>`];
    const seen=new Set();
    for(const conv of prioritizedConversations()){
      seen.add(conv.id);
      const label=`${conv.title||conv.id.slice(0,8)}${conv.running?runSuffix:''}`;
      opts.push(`<option value="${escHtml(conv.id)}"${coordId===conv.id?' selected':''}>${escHtml(label)}</option>`);
    }
    if(coordId&&!seen.has(coordId)){
      const fallbackTitle=coordTitle||coordId.slice(0,8);
      opts.push(`<option value="${escHtml(coordId)}" selected>${escHtml(fallbackTitle)}</option>`);
    }
    coordSel.innerHTML=opts.join('');
    coordSel.dataset.sig=coordSig;
  }
}

function renderCoordinatorBar(){
  const coord=boardTodos?.coordinator||{conversationId:null,title:''};
  const convMap=new Map(conversations.map(c=>[c.id,c]));
  const liveCoord=coord.conversationId?convMap.get(coord.conversationId):null;
  const curId=currentConvId();
  const titleBtn=$('coord-title-btn');
  const dot=$('coord-dot');
  const suggestBtn=$('coord-suggest-btn');
  const suggested=findSuggestedCoordinator(coord.conversationId);
  if(suggestBtn){
    if(suggested){
      const shortLabel=Array.from(suggested.title||suggested.id.slice(0,8)).slice(0,16).join('');
      suggestBtn.textContent=`⚡ ${t('coordSwitchSuggested',{title:shortLabel})}`;
      suggestBtn.title=suggested.title||suggested.id;
      suggestBtn.dataset.convId=suggested.id;
      suggestBtn.dataset.convTitle=suggested.title||'';
      suggestBtn.hidden=false;
    }else{
      suggestBtn.hidden=true;
      delete suggestBtn.dataset.convId;
      delete suggestBtn.dataset.convTitle;
    }
  }
  if(coord.conversationId){
    const displayTitle=liveCoord?.title||coord.title||coord.conversationId.slice(0,8);
    if(titleBtn){titleBtn.textContent=displayTitle;titleBtn.title=`${displayTitle} (${coord.conversationId})`;titleBtn.dataset.convId=coord.conversationId;}
    if(dot)dot.className=`conv-dot ${liveCoord?.running?'running':'idle'}`;
    hidden('coord-jump-btn',false);
    hidden('coord-digest-btn',false);
    hidden('coord-pin-btn',!curId||curId===coord.conversationId||Boolean(suggested&&suggested.id===curId));
  }else{
    if(titleBtn){titleBtn.textContent=t('boardCoordinatorUnset');titleBtn.title='';delete titleBtn.dataset.convId;}
    if(dot)dot.className='conv-dot idle';
    hidden('coord-jump-btn',true);
    hidden('coord-digest-btn',true);
    hidden('coord-pin-btn',!curId||Boolean(suggested&&suggested.id===curId));
  }
}

function syncHostTabTitle(items,today,openTotal){
  if(typeof host?.ui?.setTabTitle!=='function')return;
  let overdueCount=0,todayActive=0,todayDone=0;
  for(const it of items){
    if(it.done){if(it.dueDate===today)todayDone++;}
    else if(it.dueDate&&it.dueDate<today)overdueCount++;
    else if(it.dueDate===today)todayActive++;
  }
  const nextTitle=overdueCount>0
    ?t('tabTitleOverdue',{n:overdueCount})
    :(todayActive>0
      ?t('tabTitleToday',{n:todayActive})
      :(todayDone>0
        ?t('tabTitleAllClear')
        :(openTotal>0?`Pulse (${openTotal})`:null)));
  if(nextTitle===lastHostTabTitle)return;
  lastHostTabTitle=nextTitle;
  try{host.ui.setTabTitle(nextTitle);}catch{}
}

function syncComposeDueInput(today){
  const input=$('board-due-input');
  if(!input||document.activeElement===input)return;
  if(dateScope==='day')input.value=selectedDate;
  else if(dateScope==='unscheduled')input.value='';
  else if(dateScope==='week'){
    const weekEnd=addCalendarDays(weekMonday,6);
    input.value=(today>=weekMonday&&today<=weekEnd)?today:weekMonday;
  }else{
    input.value=today;
  }
}

function renderWeekStrip(items,today,activeGroup){
  const strip=$('week-strip');
  if(!strip)return;
  const visible=boardSub==='tasks';
  strip.hidden=!visible;
  if(!visible)return;

  const thisMonday=mondayOfWeek(today);
  const weekDays=Array.from({length:7},(_,i)=>addCalendarDays(weekMonday,i));
  const weekSunday=weekDays[6];
  const weekDiff=Math.round((diffCalendarDays(thisMonday,weekMonday)||0)/7);
  const showGoToday=!(dateScope==='day'&&selectedDate===today&&weekMonday===thisMonday);
  const weekTag=weekDiff===0?t('weekThis'):(weekDiff===-1?t('weekPrev'):(weekDiff===1?t('weekNext'):''));
  const rangeText=`${shortDateMd(weekMonday,today)}–${shortDateMd(weekSunday,today)}${!showGoToday&&weekTag?` · ${weekTag}`:''}`;
  text('week-range-label',rangeText);
  const rangeEl=$('week-range-label');
  if(rangeEl)rangeEl.title=`${weekMonday} – ${weekSunday}${weekTag?` · ${weekTag}`:''}`;
  hidden('week-today-btn',!showGoToday);

  const scopedItems=activeGroup!==null?items.filter(i=>i.group===activeGroup):items;
  const unscheduledOpen=scopedItems.filter(i=>!i.done&&!i.dueDate).length;
  text('scope-unscheduled-btn',`${t('weekScopeUnscheduled')}${unscheduledOpen>0?` (${unscheduledOpen})`:''}`);
  for(const btn of document.querySelectorAll('[data-date-scope]')){
    btn.setAttribute('aria-pressed',String(btn.dataset.dateScope===dateScope));
  }

  const dayStats=new Map();
  for(const d of weekDays)dayStats.set(d,{active:0,done:0});
  for(const item of scopedItems){
    if(!item.dueDate||!dayStats.has(item.dueDate))continue;
    const st=dayStats.get(item.dueDate);
    if(item.done)st.done++;
    else st.active++;
  }

  const wnames=weekdayNames();
  const sig=JSON.stringify([weekMonday,selectedDate,dateScope,today,language.language,weekDays.map(d=>{const s=dayStats.get(d);return `${s.active}:${s.done}`;})]);
  if(sig===lastWeekSig)return;
  lastWeekSig=sig;

  const daysEl=$('week-days');
  if(!daysEl)return;
  daysEl.innerHTML=weekDays.map((d,idx)=>{
    const st=dayStats.get(d);
    const isToday=d===today;
    const isSelected=dateScope==='day'&&selectedDate===d;
    const hasOverdue=d<today&&st.active>0;
    const allDone=st.active===0&&st.done>0;
    const cls=['week-day'];
    if(isToday)cls.push('is-today');
    if(isSelected)cls.push('is-selected');
    if(hasOverdue)cls.push('has-overdue');
    const badgeHtml=hasOverdue
      ?`<span class="wd-badge overdue">${st.active}!</span>`
      :(st.active>0
        ?`<span class="wd-badge active">${st.active}</span>`
        :(allDone?'<span class="wd-badge done">✓</span>':'<span class="wd-badge"></span>'));
    const ariaText=`${d}${st.active?` (${st.active})`:''}`;
    return `<button type="button" class="${cls.join(' ')}" data-week-day="${escHtml(d)}" aria-pressed="${isSelected}" aria-label="${escHtml(ariaText)}">
      <span class="wd-top">${escHtml(wnames[idx])}${hasOverdue?'<span class="wd-overdue-dot" aria-hidden="true"></span>':''}</span>
      <span class="wd-num">${escHtml(dayNumLabel(d))}</span>
      ${badgeHtml}
    </button>`;
  }).join('');
}

function renderCardHtml(item,ctx){
  const {today,tomorrow,convMap,coordSet}=ctx;
  const st=item.done?'done':(item.status||'todo');
  const liveConv=item.assigneeConversationId?convMap.get(item.assigneeConversationId):null;
  const isRunning=Boolean(liveConv?.running);
  const selectVal=dispatchingId===item.id&&dispatchSpawnMode?'__new__':(item.assigneeConversationId||'');
  const statusOptions=VALID_STATUSES.map(s=>`<option value="${s}"${st===s?' selected':''}>${escHtml(statusLabel(s))}</option>`).join('');
  const overdueDays=(!item.done&&item.dueDate&&item.dueDate<today)?(diffCalendarDays(item.dueDate,today)||0):0;
  const isOverdue=overdueDays>0;

  const badges=[];
  if(isOverdue){
    badges.push(`<span class="meta-tag due-overdue">⚠ ${escHtml(t('dueOverdueDays',{n:overdueDays}))} · ${escHtml(shortDateMd(item.dueDate,today))}</span>`);
    badges.push(`<button type="button" class="badge-action-btn" data-card-action="move-today">↪ ${escHtml(t('overdueMoveToday'))}</button>`);
  }else if(item.dueDate===today){
    badges.push(`<span class="meta-tag due-today">${escHtml(t('dueToday'))}</span>`);
    if(!item.done)badges.push(`<button type="button" class="badge-action-btn tomorrow" data-card-action="move-tomorrow">↪ ${escHtml(t('moveTomorrow'))}</button>`);
  }else if(item.dueDate===tomorrow){
    badges.push(`<span class="meta-tag due-soon">${escHtml(t('dueTomorrow'))}</span>`);
  }else if(item.dueDate){
    badges.push(`<span class="meta-tag due-date">${escHtml(shortDateMd(item.dueDate,today))}</span>`);
  }else if(!item.done&&(dateScope==='unscheduled'||dateScope==='all')){
    badges.push(`<button type="button" class="badge-action-btn schedule" data-card-action="move-today">${escHtml(t('scheduleToday'))}</button>`);
  }
  if(item.priority==='high')badges.push(`<span class="meta-tag prio-high">${escHtml(t('todoPriorityHigh'))}</span>`);
  else if(item.priority==='low')badges.push(`<span class="meta-tag">${escHtml(t('todoPriorityLow'))}</span>`);
  if(item.group)badges.push(`<span class="meta-tag">${escHtml(item.group)}</span>`);
  if(item.source==='ai')badges.push(`<span class="meta-tag ai">${escHtml(t('todoSourceAi'))}</span>`);
  if(item.dispatchCount>0)badges.push(`<span class="dispatch-count">×${item.dispatchCount}${item.dispatchedAt?` · ${escHtml(relTime(item.dispatchedAt))}`:''}</span>`);

  let drawerHtml='';
  if(editingId===item.id){
    drawerHtml=`<div class="board-drawer" data-drawer="edit">
      <div class="board-drawer-row"><input type="text" id="board-edit-title" maxlength="140" value="${escHtml(item.title)}"></div>
      <div class="board-drawer-row">
        <input type="date" id="board-edit-due" value="${escHtml(item.dueDate||'')}" aria-label="${escHtml(t('dueDateLabel'))}">
        <button type="button" class="pill-btn subtle" data-card-action="set-edit-today">${escHtml(t('dueToday'))}</button>
        <button type="button" class="pill-btn subtle" data-card-action="set-edit-tomorrow">${escHtml(t('dueTomorrow'))}</button>
        <button type="button" class="pill-btn subtle" data-card-action="clear-edit-due">${escHtml(t('dueClearBtn'))}</button>
      </div>
      <div class="board-drawer-row">
        <input type="text" id="board-edit-group" maxlength="24" list="board-group-list" value="${escHtml(item.group||'')}" placeholder="${escHtml(t('todoGroupPlaceholder'))}">
        <input type="text" id="board-edit-note" maxlength="240" value="${escHtml(item.note||'')}" placeholder="${escHtml(t('todoNotePlaceholder'))}">
      </div>
      <div class="board-drawer-row">
        <button type="button" class="pill-btn accent" data-card-action="save-edit">${escHtml(t('todoSave'))}</button>
        <button type="button" class="pill-btn" data-card-action="cancel-drawer">${escHtml(t('todoCancel'))}</button>
      </div>
    </div>`;
  }else if(dispatchingId===item.id){
    const spawnMode=dispatchSpawnMode||!item.assigneeConversationId;
    drawerHtml=`<div class="board-drawer" data-drawer="dispatch">
      ${spawnMode?`<div class="board-drawer-row">
        <input type="text" id="board-dispatch-new-title" maxlength="80" value="${escHtml(item.title.slice(0,80))}" placeholder="${escHtml(t('boardNewConvPlaceholder'))}">
        <select id="board-dispatch-model" aria-label="Model">
          <option value="flash">flash</option>
          <option value="pro">pro</option>
          <option value="flash_lite">flash_lite</option>
        </select>
      </div>`:''}
      <div class="board-drawer-row">
        <input type="text" id="board-dispatch-instruction" maxlength="1000" placeholder="${escHtml(t('boardInstructionPlaceholder'))}">
      </div>
      <div class="board-drawer-row">
        <button type="button" class="pill-btn accent" data-card-action="confirm-dispatch">${escHtml(t('boardDispatchSend'))}</button>
        <button type="button" class="pill-btn" data-card-action="cancel-drawer">${escHtml(t('todoCancel'))}</button>
      </div>
    </div>`;
  }else if(reportingId===item.id){
    const repStatusOpts=VALID_STATUSES.map(s=>`<option value="${s}"${(st==='in_progress'?'done':st)===s?' selected':''}>${escHtml(statusLabel(s))}</option>`).join('');
    drawerHtml=`<div class="board-drawer" data-drawer="report">
      <div class="board-drawer-row">
        <select id="board-report-status" aria-label="Status">${repStatusOpts}</select>
        <input type="text" id="board-report-msg" maxlength="300" placeholder="${escHtml(t('boardReportPlaceholder'))}">
      </div>
      <div class="board-drawer-row">
        ${coordSet?`<label class="board-check"><input type="checkbox" id="board-report-notify" checked><span>${escHtml(t('boardNotifyCoord'))}</span></label>`:''}
        <button type="button" class="pill-btn accent" data-card-action="confirm-report">${escHtml(t('boardSubmitReport'))}</button>
        <button type="button" class="pill-btn" data-card-action="cancel-drawer">${escHtml(t('todoCancel'))}</button>
      </div>
    </div>`;
  }

  const reports=Array.isArray(item.reports)?item.reports:[];
  let reportsHtml='';
  if(reports.length){
    const expanded=expandedReports.has(item.id);
    const shown=expanded?reports:reports.slice(0,1);
    reportsHtml=`<div class="board-reports">
      ${shown.map(r=>`<div class="report-line">
        ${r.status?`<span class="meta-tag">${escHtml(statusLabel(r.status))}</span>`:''}
        <span class="report-msg">${r.author?`<strong>${escHtml(r.author)}</strong>: `:''}${escHtml(r.message)}</span>
        <span class="report-time">${escHtml(relTime(r.at))}</span>
      </div>`).join('')}
      ${reports.length>1?`<button type="button" class="report-more-btn" data-card-action="toggle-reports">${expanded?(language.language==='en'?'Show less':(language.language==='zh-TW'?'收起歷史':'收起历史')):(language.language==='en'?`Show all ${reports.length} updates`:(language.language==='zh-TW'?`展開全部 ${reports.length} 條回報`:`展开全部 ${reports.length} 条汇报`))}</button>`:''}
    </div>`;
  }

  return `<article class="board-card status-${escHtml(st)}${isOverdue?' is-overdue':''}" data-todo-id="${escHtml(item.id)}">
    <div class="board-card-head">
      <select class="status-select" data-card-status data-status="${escHtml(st)}" aria-label="Task status">${statusOptions}</select>
      <div class="board-card-title-wrap">
        <div class="board-card-title" data-card-title>${escHtml(item.title)}</div>
        ${badges.length?`<div class="board-card-badges">${badges.join('')}</div>`:''}
      </div>
      <div class="card-icon-actions">
        <button type="button" class="card-icon-btn" data-card-action="edit" title="${escHtml(t('todoEdit'))}" aria-label="${escHtml(t('todoEdit'))}">✎</button>
        <button type="button" class="card-icon-btn del" data-card-action="delete" title="${escHtml(t('todoDelete'))}" aria-label="${escHtml(t('todoDelete'))}">×</button>
      </div>
    </div>
    ${item.note?`<p class="board-card-note">${escHtml(item.note)}</p>`:''}
    <div class="board-assign-row">
      <span class="conv-dot ${isRunning?'running':'idle'}" title="${escHtml(isRunning?t('boardConvRunning'):t('boardConvIdle'))}"></span>
      <select class="card-assignee-select" data-card-assignee aria-label="Assigned conversation">${buildConversationOptionHtml(selectVal,true)}</select>
      ${item.assigneeConversationId?`<button type="button" class="pill-btn" data-card-action="jump" title="${escHtml(t('boardOpenConv'))}">↗ ${escHtml(t('boardJumpCoord'))}</button>`:''}
      <button type="button" class="pill-btn accent" data-card-action="dispatch">${escHtml(item.dispatchCount>0?t('boardRedispatch'):t('boardDispatch'))}</button>
      <button type="button" class="pill-btn" data-card-action="report">${escHtml(t('boardReportBtn'))}</button>
    </div>
    ${drawerHtml}
    ${reportsHtml}
  </article>`;
}

function renderOverdueSectionHtml(overdueItems,ctx){
  if(!overdueItems.length)return '';
  return `<section class="overdue-section" id="board-overdue-box" aria-label="Overdue tasks">
    <div class="overdue-head">
      <span class="overdue-title">⚠ ${escHtml(t('overdueSectionTitle',{n:overdueItems.length}))}</span>
      <button type="button" class="pill-btn danger-solid" data-board-action="reschedule-all-overdue">↪ ${escHtml(t('overdueMoveAllToday'))}</button>
    </div>
    ${overdueItems.map(item=>renderCardHtml(item,ctx)).join('')}
  </section>`;
}

function renderBoard(force=false){
  const todos=boardTodos||{items:[],events:[],activeCount:0,doneCount:0,groups:[],statusCounts:{todo:0,in_progress:0,review:0,blocked:0,done:0},coordinator:{conversationId:null,title:''}};
  const today=effectiveToday();
  if(today!==lastSeenToday){
    const wasOnToday=selectedDate===lastSeenToday;
    const wasOnThisWeek=weekMonday===mondayOfWeek(lastSeenToday);
    lastSeenToday=today;
    if(wasOnToday)selectedDate=today;
    if(wasOnThisWeek)weekMonday=mondayOfWeek(today);
    if(!composeDueTouched)syncComposeDueInput(today);
    lastBoardSig='';lastWeekSig='';
  }else if(!composeDueTouched&&$('board-due-input')&&!$('board-due-input').dataset.initialized){
    $('board-due-input').dataset.initialized='1';
    syncComposeDueInput(today);
  }

  syncStaticConvSelects();
  renderCoordinatorBar();

  const items=todos.items||[];
  const events=todos.events||[];
  const counts=todos.statusCounts||{
    todo:items.filter(i=>!i.done&&(i.status||'todo')==='todo').length,
    in_progress:items.filter(i=>!i.done&&i.status==='in_progress').length,
    review:items.filter(i=>!i.done&&i.status==='review').length,
    blocked:items.filter(i=>!i.done&&i.status==='blocked').length,
    done:items.filter(i=>i.done).length,
  };
  const openTotal=(counts.todo||0)+(counts.in_progress||0)+(counts.review||0)+(counts.blocked||0);
  syncHostTabTitle(items,today,openTotal);

  text('board-sub-tasks',t('boardTasksTab',{n:openTotal}));
  text('board-sub-feed',t('boardFeedTab',{n:events.length}));
  for(const btn of document.querySelectorAll('[data-board-sub]')){
    btn.setAttribute('aria-pressed',String(btn.dataset.boardSub===boardSub));
  }
  hidden('board-search-wrap',boardSub!=='tasks');
  hidden('board-search-clear',!searchQuery.length);
  hidden('board-status-filters',boardSub!=='tasks');
  hidden('board-task-list',boardSub!=='tasks');
  hidden('board-feed-list',boardSub!=='feed');
  hidden('board-clear-done-btn',!(counts.done>0));

  text('bf-open',t('boardFilterOpen',{n:openTotal}));
  text('bf-todo',`${t('boardStatusTodo')}${counts.todo?` (${counts.todo})`:''}`);
  text('bf-in_progress',`${t('boardStatusInProgress')}${counts.in_progress?` (${counts.in_progress})`:''}`);
  text('bf-review',`${t('boardStatusReview')}${counts.review?` (${counts.review})`:''}`);
  text('bf-blocked',`${t('boardStatusBlocked')}${counts.blocked?` (${counts.blocked})`:''}`);
  text('bf-done',`${t('boardStatusDone')}${counts.done?` (${counts.done})`:''}`);
  for(const chip of document.querySelectorAll('[data-status-filter]')){
    chip.setAttribute('aria-pressed',String(chip.dataset.statusFilter===statusFilter));
  }

  const activeGroups=Array.isArray(todos.groups)?todos.groups:[...new Set(items.filter(i=>!i.done&&i.group).map(i=>i.group))];
  const doneGroups=Array.isArray(todos.doneGroups)?todos.doneGroups:[...new Set(items.filter(i=>i.done&&i.group).map(i=>i.group))];
  const allGroups=Array.isArray(todos.allGroups)?todos.allGroups:[...new Set([...activeGroups,...doneGroups])];
  const visibleGroups=statusFilter==='done'?doneGroups:activeGroups;
  const dl=$('board-group-list');
  if(dl){
    const dlSig=allGroups.join('\u0001');
    if(dl.dataset.sig!==dlSig){
      dl.dataset.sig=dlSig;
      dl.innerHTML=allGroups.map(g=>`<option value="${escHtml(g)}"></option>`).join('');
    }
  }
  let activeGroup=groupFilter.startsWith('group:')?groupFilter.slice(6):null;
  if(activeGroup!==null&&!visibleGroups.includes(activeGroup)){groupFilter='all';activeGroup=null;}
  const groupBar=$('board-group-bar');
  if(groupBar){
    const showGroups=boardSub==='tasks'&&visibleGroups.length>0;
    groupBar.hidden=!showGroups;
    if(showGroups){
      const groupCounts=new Map();
      for(const it of items){
        if(!it.group)continue;
        if(statusFilter==='done'?(!it.done):(it.done))continue;
        groupCounts.set(it.group,(groupCounts.get(it.group)||0)+1);
      }
      const pills=[
        `<button type="button" class="group-pill" data-group-filter="all" aria-pressed="${groupFilter==='all'}">${escHtml(t('todoGroupAll'))}</button>`,
        ...visibleGroups.map(g=>{
          const cnt=groupCounts.get(g)||0;
          return `<button type="button" class="group-pill" data-group-filter="group:${escHtml(g)}" aria-pressed="${groupFilter===`group:${g}`}">${escHtml(cnt?`${g} (${cnt})`:g)}</button>`;
        }),
      ].join('');
      if(groupBar.dataset.sig!==pills){groupBar.dataset.sig=pills;groupBar.innerHTML=pills;}
    }
  }

  renderWeekStrip(items,today,activeGroup);

  if(boardSub==='feed'){
    renderFeed(events,force);
    return;
  }

  // Defer task-list DOM rebuild during background polls if user is actively typing/selecting inside a card drawer.
  const listEl=$('board-task-list');
  const activeEl=document.activeElement;
  const interactingInList=Boolean(listEl&&activeEl&&listEl.contains(activeEl)&&activeEl.matches('input,textarea,select'));
  if(!force&&(editingId||dispatchingId||reportingId||interactingInList))return;

  const convMap=new Map(conversations.map(c=>[c.id,c]));
  const needle=searchQuery.trim().toLowerCase();
  const matchesSearch=item=>{
    if(!needle)return true;
    const liveTitle=item.assigneeConversationId?(convMap.get(item.assigneeConversationId)?.title||''):'';
    if([item.id,item.title,item.group,item.note,item.dueDate,item.assigneeTitle,liveTitle].some(v=>String(v||'').toLowerCase().includes(needle)))return true;
    return Array.isArray(item.reports)&&item.reports.some(r=>String(r.message||'').toLowerCase().includes(needle)||String(r.author||'').toLowerCase().includes(needle));
  };

  const baseMatches=items.filter(item=>{
    const st=item.done?'done':(item.status||'todo');
    if(statusFilter==='open'){if(item.done)return false;}
    else if(st!==statusFilter)return false;
    if(activeGroup!==null&&item.group!==activeGroup)return false;
    if(!matchesSearch(item))return false;
    return true;
  });

  const convRunSig=conversations.map(c=>`${c.id}:${c.running?1:0}:${c.pinned?1:0}:${c.title}`).join(',');
  const minuteBucket=Math.floor((Date.now()+serverOffset)/60000);
  const sig=JSON.stringify([todos.revision,today,dateScope,selectedDate,weekMonday,statusFilter,groupFilter,needle,language.language,editingId,dispatchingId,dispatchSpawnMode,reportingId,[...expandedReports],convRunSig,minuteBucket]);
  if(!force&&sig===lastBoardSig)return;
  lastBoardSig=sig;

  if(!listEl)return;
  const ctx={today,tomorrow:addCalendarDays(today,1),convMap,coordSet:Boolean(todos.coordinator?.conversationId)};
  const overdueMatches=statusFilter==='done'
    ?[]
    :baseMatches
      .filter(i=>!i.done&&i.dueDate&&i.dueDate<today)
      .sort((a,b)=>a.dueDate.localeCompare(b.dueDate)||String(a.id).localeCompare(String(b.id)));
  const overdueSet=new Set(overdueMatches.map(i=>i.id));

  const groupScopedItems=activeGroup!==null?items.filter(i=>i.group===activeGroup):items;
  const unscheduledOpenCount=groupScopedItems.filter(i=>!i.done&&!i.dueDate).length;

  const parts=[];

  if(dateScope==='day'){
    const dayAll=groupScopedItems.filter(i=>i.dueDate===selectedDate);
    const dayDoneTotal=dayAll.filter(i=>i.done).length;
    const dayTotal=dayAll.length;
    const allClear=dayTotal>0&&dayDoneTotal===dayTotal;
    const pct=dayTotal>0?Math.round((dayDoneTotal/dayTotal)*100):0;
    const progressHtml=dayTotal>0
      ?`<div class="day-focus-progress">
          <span class="day-focus-stat${allClear?' all-clear':''}">${escHtml(allClear?t('dayAllClear',{total:dayTotal}):t('dayProgress',{done:dayDoneTotal,total:dayTotal}))}</span>
          <span class="day-progress-track${allClear?' all-clear':''}"><i style="width:${pct}%"></i></span>
        </div>`
      :'';
    parts.push(`<div class="day-focus-bar">
      <span class="day-focus-title">${escHtml(formatDayTitle(selectedDate,today))}</span>
      ${progressHtml}
    </div>`);

    // On Today view, pin ALL overdue items at top; on past day view, that day's overdue items appear directly below.
    if(selectedDate===today&&overdueMatches.length>0){
      parts.push(renderOverdueSectionHtml(overdueMatches,ctx));
    }

    const dayItems=baseMatches.filter(i=>i.dueDate===selectedDate);
    if(dayItems.length){
      parts.push(dayItems.map(item=>renderCardHtml(item,ctx)).join(''));
    }else if(!(selectedDate===today&&overdueMatches.length>0)){
      const emptyMsg=items.length===0?t('boardEmptyTasks'):(needle?t('todoEmptyFiltered'):(statusFilter==='done'?t('todoEmptyDone'):t('dayEmpty')));
      parts.push(`<p class="board-empty">${escHtml(emptyMsg)}</p>`);
    }
    const otherSearchMatches=needle?baseMatches.filter(i=>i.dueDate!==selectedDate&&!(selectedDate===today&&overdueSet.has(i.id))).length:0;
    if(otherSearchMatches>0){
      parts.push(`<div class="board-hint-bar">
        <span>${escHtml(t('boardSearchAllHint',{n:otherSearchMatches}))}</span>
        <button type="button" class="pill-btn accent" data-board-action="open-search-all">${escHtml(t('boardSearchAllBtn'))} →</button>
      </div>`);
    }

    if(statusFilter==='open'&&dayDoneTotal>0){
      parts.push(`<div class="board-hint-bar">
        <span>✓ ${escHtml(t('dayDoneHint',{n:dayDoneTotal}))}</span>
        <button type="button" class="pill-btn" data-board-action="open-day-done">${escHtml(t('dayViewDoneBtn'))}</button>
      </div>`);
    }
    if(statusFilter!=='done'&&unscheduledOpenCount>0){
      parts.push(`<div class="board-hint-bar">
        <span>${escHtml(t('unscheduledHint',{n:unscheduledOpenCount}))}</span>
        <button type="button" class="pill-btn accent" data-board-action="open-unscheduled">${escHtml(t('unscheduledViewBtn'))} →</button>
      </div>`);
    }
  }else if(dateScope==='week'){
    if(overdueMatches.length>0){
      parts.push(renderOverdueSectionHtml(overdueMatches,ctx));
    }
    const weekDays=Array.from({length:7},(_,i)=>addCalendarDays(weekMonday,i));
    let anyDayCards=false;
    for(const d of weekDays){
      const dItems=baseMatches.filter(i=>i.dueDate===d&&!overdueSet.has(i.id));
      if(!dItems.length)continue;
      anyDayCards=true;
      parts.push(`<div class="day-group-head">
        <button type="button" class="day-group-btn${d===today?' is-today':''}" data-jump-day="${escHtml(d)}">${escHtml(formatDayTitle(d,today))}</button>
        <span class="day-group-count">${dItems.length}</span>
      </div>`);
      parts.push(dItems.map(item=>renderCardHtml(item,ctx)).join(''));
    }
    if(!anyDayCards&&!overdueMatches.length){
      parts.push(`<p class="board-empty">${escHtml(items.length===0?t('boardEmptyTasks'):t('weekEmpty'))}</p>`);
    }
  }else if(dateScope==='unscheduled'){
    const unsched=baseMatches.filter(i=>!i.dueDate);
    if(unsched.length){
      parts.push(unsched.map(item=>renderCardHtml(item,ctx)).join(''));
    }else{
      parts.push(`<p class="board-empty">${escHtml(items.length===0?t('boardEmptyTasks'):(statusFilter==='done'?t('todoEmptyDone'):t('todoEmptyFiltered')))}</p>`);
    }
  }else{
    // 'all'
    if(overdueMatches.length>0){
      parts.push(renderOverdueSectionHtml(overdueMatches,ctx));
    }
    const rest=baseMatches.filter(i=>!overdueSet.has(i.id));
    if(rest.length){
      parts.push(rest.map(item=>renderCardHtml(item,ctx)).join(''));
    }else if(!overdueMatches.length){
      parts.push(`<p class="board-empty">${escHtml(items.length===0?t('boardEmptyTasks'):(statusFilter==='done'?t('todoEmptyDone'):t('todoEmptyFiltered')))}</p>`);
    }
  }

  listEl.innerHTML=parts.join('');
}

function renderFeed(events,force=false){
  const feedEl=$('board-feed-list');
  if(!feedEl)return;
  const convTitleSig=conversations.map(c=>`${c.id}:${c.title}`).join(',');
  const minuteBucket=Math.floor((Date.now()+serverOffset)/60000);
  const sig=JSON.stringify([events.map(e=>e.id),language.language,convTitleSig,minuteBucket]);
  if(!force&&sig===lastFeedSig)return;
  lastFeedSig=sig;
  if(!events.length){
    feedEl.innerHTML=`<p class="board-empty">${escHtml(t('boardEmptyFeed'))}</p>`;
    return;
  }
  const convMap=new Map(conversations.map(c=>[c.id,c]));
  const typeLabel=type=>({
    dispatch:t('boardEventDispatch'),
    report:t('boardEventReport'),
    assign:t('boardEventAssign'),
    status:t('boardEventStatus'),
    coordinator:t('boardEventCoordinator'),
  }[type]||type);
  feedEl.innerHTML=events.map(ev=>{
    const convId=ev.toConversationId||ev.fromConversationId;
    const convTitle=convId?(convMap.get(convId)?.title||ev.toTitle||convId.slice(0,8)):'';
    return `<article class="feed-item">
      <div class="feed-head">
        <span class="feed-type ${escHtml(ev.type)}">${escHtml(typeLabel(ev.type))}</span>
        ${ev.todoTitle?`<span class="feed-title">${escHtml(ev.todoTitle)}</span>`:''}
        ${ev.status?`<span class="meta-tag">${escHtml(statusLabel(ev.status))}</span>`:''}
        <span class="feed-time">${escHtml(relTime(ev.at))}</span>
      </div>
      ${ev.message?`<p class="feed-msg">${escHtml(ev.message)}</p>`:''}
      ${convId?`<button type="button" class="feed-conv-btn" data-jump-conv="${escHtml(convId)}">↗ ${escHtml(convTitle)}</button>`:''}
    </article>`;
  }).join('');
}

// === Blackboard Event Bindings ===

$('coord-title-btn')?.addEventListener('click',()=>{
  const id=$('coord-title-btn')?.dataset?.convId;
  if(id)openConversation(id);
});
$('coord-jump-btn')?.addEventListener('click',()=>{
  const id=boardTodos?.coordinator?.conversationId;
  if(id)openConversation(id);
});
$('coord-suggest-btn')?.addEventListener('click',async()=>{
  const btn=$('coord-suggest-btn');
  const cid=btn?.dataset?.convId||'';
  if(!cid)return;
  await runTodoMutation({action:'setCoordinator',conversationId:cid,title:btn?.dataset?.convTitle||''});
});
$('coord-pin-btn')?.addEventListener('click',async()=>{
  const cid=currentConvId();
  if(!cid)return;
  const conv=conversations.find(c=>c.id===cid);
  await runTodoMutation({action:'setCoordinator',conversationId:cid,title:conv?.title||''});
});
$('coord-select')?.addEventListener('change',async(e)=>{
  const cid=e.target.value||'';
  const conv=conversations.find(c=>c.id===cid);
  await runTodoMutation({action:'setCoordinator',conversationId:cid||null,title:conv?.title||''});
});
$('coord-digest-btn')?.addEventListener('click',async()=>{
  const btn=$('coord-digest-btn');
  if(!btn||btn.disabled)return;
  btn.disabled=true;
  try{
    await postJson('/api/board/digest',{language:language.language});
    showBanner(t('boardDigestSent'),false,2500);
  }catch(err){
    showBanner(err?.message||t('boardActionFailed'),true,4000);
  }finally{
    btn.disabled=false;
  }
});

$('week-prev-btn')?.addEventListener('click',()=>{
  weekMonday=addCalendarDays(weekMonday,-7);
  if(dateScope==='day')selectedDate=addCalendarDays(selectedDate,-7);
  composeDueTouched=false;
  syncComposeDueInput(effectiveToday());
  renderBoard(true);
});
$('week-next-btn')?.addEventListener('click',()=>{
  weekMonday=addCalendarDays(weekMonday,7);
  if(dateScope==='day')selectedDate=addCalendarDays(selectedDate,7);
  composeDueTouched=false;
  syncComposeDueInput(effectiveToday());
  renderBoard(true);
});
$('week-today-btn')?.addEventListener('click',()=>{
  const td=effectiveToday();
  dateScope='day';localSet('ag-pulse-board-scope','day');selectedDate=td;weekMonday=mondayOfWeek(td);
  composeDueTouched=false;
  syncComposeDueInput(td);
  renderBoard(true);
});
for(const btn of document.querySelectorAll('[data-date-scope]')){
  btn.addEventListener('click',()=>{
    dateScope=btn.dataset.dateScope||'day';
    localSet('ag-pulse-board-scope',dateScope);
    const td=effectiveToday();
    if(dateScope==='day'){
      const weekEnd=addCalendarDays(weekMonday,6);
      if(selectedDate<weekMonday||selectedDate>weekEnd){
        selectedDate=(td>=weekMonday&&td<=weekEnd)?td:weekMonday;
      }
    }
    composeDueTouched=false;
    syncComposeDueInput(td);
    renderBoard(true);
  });
}
$('week-days')?.addEventListener('click',(e)=>{
  const dayBtn=e.target?.closest?.('[data-week-day]');
  if(!dayBtn?.dataset?.weekDay)return;
  dateScope='day';localSet('ag-pulse-board-scope','day');
  selectedDate=dayBtn.dataset.weekDay;
  weekMonday=mondayOfWeek(selectedDate);
  composeDueTouched=false;
  syncComposeDueInput(effectiveToday());
  renderBoard(true);
});
$('board-due-input')?.addEventListener('change',()=>{composeDueTouched=true;});

$('board-prio-btn')?.addEventListener('click',()=>{
  draftPriority=draftPriority==='normal'?'high':(draftPriority==='high'?'low':'normal');
  syncDraftPriorityButton();
});
$('board-compose')?.addEventListener('submit',async(e)=>{
  e.preventDefault();
  const titleInput=$('board-title-input'),groupInput=$('board-group-input'),assigneeSel=$('board-assignee-input'),dueInput=$('board-due-input');
  const title=(titleInput?.value||'').trim();
  if(!title){titleInput?.focus();return;}
  const assigneeId=assigneeSel?.value||'';
  const conv=conversations.find(c=>c.id===assigneeId);
  const dueDate=(dueInput?.value||'').trim()||null;
  const res=await runTodoMutation({
    action:'add',
    title,
    group:(groupInput?.value||'').trim(),
    dueDate,
    priority:draftPriority,
    source:'manual',
    conversationId:currentConvId(),
    assigneeConversationId:assigneeId||null,
    assigneeTitle:conv?.title||'',
  });
  if(res){
    if(titleInput){titleInput.value='';titleInput.focus();}
    draftPriority='normal';
    syncDraftPriorityButton();
    if(dueDate&&dateScope==='day'&&dueDate!==selectedDate){
      selectedDate=dueDate;
      weekMonday=mondayOfWeek(dueDate);
    }else if(!dueDate&&dateScope==='day'){
      dateScope='unscheduled';localSet('ag-pulse-board-scope','unscheduled');
    }
    composeDueTouched=false;
    syncComposeDueInput(effectiveToday());
    renderBoard(true);
  }
});

$('board-search-input')?.addEventListener('input',(e)=>{
  searchQuery=e.target.value||'';
  hidden('board-search-clear',!searchQuery.length);
  renderBoard(true);
});
$('board-search-clear')?.addEventListener('click',()=>{
  const inp=$('board-search-input');
  if(inp){inp.value='';inp.focus();}
  searchQuery='';
  hidden('board-search-clear',true);
  renderBoard(true);
});
$('board-search-input')?.addEventListener('keydown',(e)=>{
  if(e.key==='Escape'&&searchQuery){
    e.preventDefault();
    e.target.value='';
    searchQuery='';
    hidden('board-search-clear',true);
    renderBoard(true);
  }
});
for(const btn of document.querySelectorAll('[data-board-sub]')){
  btn.addEventListener('click',()=>{boardSub=btn.dataset.boardSub;renderBoard(true);});
}
for(const chip of document.querySelectorAll('[data-status-filter]')){
  chip.addEventListener('click',()=>{statusFilter=chip.dataset.statusFilter;renderBoard(true);});
}
$('board-group-bar')?.addEventListener('click',(e)=>{
  const pill=e.target?.closest?.('[data-group-filter]');
  if(!pill)return;
  groupFilter=pill.dataset.groupFilter||'all';
  renderBoard(true);
});
$('board-clear-done-btn')?.addEventListener('click',()=>{
  editingId=null;dispatchingId=null;reportingId=null;
  void runTodoMutation({action:'clearCompleted'});
});

$('board-task-list')?.addEventListener('change',async(e)=>{
  const card=e.target?.closest?.('.board-card');
  const id=card?.dataset?.todoId;
  if(!id)return;
  if(e.target.matches('[data-card-status]')){
    await runTodoMutation({action:'setStatus',id,status:e.target.value,conversationId:currentConvId()});
    return;
  }
  if(e.target.matches('[data-card-assignee]')){
    const val=e.target.value;
    if(val==='__new__'){
      editingId=null;reportingId=null;dispatchingId=id;dispatchSpawnMode=true;
      renderBoard(true);
      $('board-dispatch-new-title')?.focus();
      return;
    }
    if(dispatchingId===id)dispatchSpawnMode=!val;
    const conv=conversations.find(c=>c.id===val);
    await runTodoMutation({
      action:'assign',
      id,
      assigneeConversationId:val||null,
      assigneeTitle:conv?.title||'',
      fromConversationId:currentConvId(),
    });
  }
});

$('board-task-list')?.addEventListener('dblclick',(e)=>{
  const titleEl=e.target?.closest?.('[data-card-title]');
  const id=titleEl?.closest?.('.board-card')?.dataset?.todoId;
  if(!id)return;
  dispatchingId=null;reportingId=null;editingId=id;
  renderBoard(true);
  const input=$('board-edit-title');
  input?.focus();input?.select?.();
});

$('board-task-list')?.addEventListener('click',async(e)=>{
  const jumpDayBtn=e.target?.closest?.('[data-jump-day]');
  if(jumpDayBtn?.dataset?.jumpDay){
    dateScope='day';localSet('ag-pulse-board-scope','day');
    selectedDate=jumpDayBtn.dataset.jumpDay;
    weekMonday=mondayOfWeek(selectedDate);
    composeDueTouched=false;
    syncComposeDueInput(effectiveToday());
    renderBoard(true);
    return;
  }
  const boardActionBtn=e.target?.closest?.('[data-board-action]');
  if(boardActionBtn){
    const act=boardActionBtn.dataset.boardAction;
    if(act==='reschedule-all-overdue'){
      const td=effectiveToday();
      const box=$('board-overdue-box');
      const ids=box?[...box.querySelectorAll('.board-card[data-todo-id]')].map(el=>el.dataset.todoId).filter(Boolean):[];
      if(!ids.length)return;
      const res=await runTodoMutation({action:'rescheduleOverdue',targetDate:td,ids});
      if(res)showBanner(t('overdueMovedAll',{n:ids.length}),false,2800);
      return;
    }
    if(act==='open-unscheduled'){
      dateScope='unscheduled';localSet('ag-pulse-board-scope','unscheduled');composeDueTouched=false;syncComposeDueInput(effectiveToday());renderBoard(true);
      return;
    }
    if(act==='open-day-done'){
      statusFilter='done';renderBoard(true);
      return;
    }
    if(act==='open-search-all'){
      dateScope='all';localSet('ag-pulse-board-scope','all');composeDueTouched=false;syncComposeDueInput(effectiveToday());renderBoard(true);
      return;
    }
  }
  const actionBtn=e.target?.closest?.('[data-card-action]');
  if(!actionBtn)return;
  const card=actionBtn.closest('.board-card');
  const id=card?.dataset?.todoId;
  if(!id)return;
  const action=actionBtn.dataset.cardAction;
  const item=(boardTodos?.items||[]).find(x=>x.id===id);

  if(action==='move-today'){
    await runTodoMutation({action:'setDueDate',id,dueDate:effectiveToday()});
    return;
  }
  if(action==='move-tomorrow'){
    await runTodoMutation({action:'setDueDate',id,dueDate:addCalendarDays(effectiveToday(),1)});
    return;
  }
  if(action==='set-edit-today'){
    const inp=$('board-edit-due');
    if(inp)inp.value=effectiveToday();
    return;
  }
  if(action==='set-edit-tomorrow'){
    const inp=$('board-edit-due');
    if(inp)inp.value=addCalendarDays(effectiveToday(),1);
    return;
  }
  if(action==='clear-edit-due'){
    const inp=$('board-edit-due');
    if(inp)inp.value='';
    return;
  }
  if(action==='delete'){
    if(editingId===id)editingId=null;
    if(dispatchingId===id)dispatchingId=null;
    if(reportingId===id)reportingId=null;
    await runTodoMutation({action:'delete',id});
    return;
  }
  if(action==='edit'){
    dispatchingId=null;reportingId=null;
    editingId=editingId===id?null:id;
    renderBoard(true);
    if(editingId){const inp=$('board-edit-title');inp?.focus();inp?.select?.();}
    return;
  }
  if(action==='cancel-drawer'){
    editingId=null;dispatchingId=null;dispatchSpawnMode=false;reportingId=null;
    renderBoard(true);
    return;
  }
  if(action==='save-edit'){
    const title=($('board-edit-title')?.value||'').trim();
    if(!title){$('board-edit-title')?.focus();return;}
    const res=await runTodoMutation({
      action:'update',
      id,
      title,
      group:($('board-edit-group')?.value||'').trim(),
      note:($('board-edit-note')?.value||'').trim(),
      dueDate:($('board-edit-due')?.value||'').trim()||null,
    });
    if(res){editingId=null;renderBoard(true);}
    return;
  }
  if(action==='jump'){
    if(item?.assigneeConversationId)openConversation(item.assigneeConversationId);
    return;
  }
  if(action==='dispatch'){
    editingId=null;reportingId=null;
    if(dispatchingId===id){dispatchingId=null;dispatchSpawnMode=false;}
    else{dispatchingId=id;dispatchSpawnMode=!item?.assigneeConversationId;}
    renderBoard(true);
    if(dispatchingId){($('board-dispatch-instruction')||$('board-dispatch-new-title'))?.focus();}
    return;
  }
  if(action==='confirm-dispatch'){
    if(actionBtn.disabled)return;
    const spawnMode=dispatchSpawnMode||!item?.assigneeConversationId;
    const instruction=($('board-dispatch-instruction')?.value||'').trim();
    const payload={
      todoId:id,
      instruction,
      fromConversationId:currentConvId(),
      language:language.language,
    };
    if(spawnMode){
      const newTitle=($('board-dispatch-new-title')?.value||'').trim();
      if(!newTitle){$('board-dispatch-new-title')?.focus();return;}
      payload.newTitle=newTitle;
      payload.model=$('board-dispatch-model')?.value||'flash';
    }else{
      payload.targetConversationId=item.assigneeConversationId;
      payload.targetTitle=item.assigneeTitle||'';
    }
    actionBtn.disabled=true;
    actionBtn.textContent=t('boardDispatching');
    try{
      const out=await postJson('/api/board/dispatch',payload);
      if(out.todos)applyTodosSnapshot(out.todos);
      if(Array.isArray(out.conversations))conversations=out.conversations;
      dispatchingId=null;dispatchSpawnMode=false;
      renderBoard(true);
      showBanner(`${t('boardDispatched')} → ${out.conversationTitle||out.conversationId?.slice(0,8)||''}`,false,3000);
    }catch(err){
      showBanner(err?.message||t('boardActionFailed'),true,4500);
      actionBtn.disabled=false;
      actionBtn.textContent=t('boardDispatchSend');
    }
    return;
  }
  if(action==='report'){
    editingId=null;dispatchingId=null;dispatchSpawnMode=false;
    reportingId=reportingId===id?null:id;
    renderBoard(true);
    if(reportingId)$('board-report-msg')?.focus();
    return;
  }
  if(action==='confirm-report'){
    if(actionBtn.disabled)return;
    const message=($('board-report-msg')?.value||'').trim();
    if(!message){$('board-report-msg')?.focus();return;}
    const status=$('board-report-status')?.value||item?.status||'in_progress';
    const notifyCoordinator=Boolean($('board-report-notify')?.checked);
    actionBtn.disabled=true;
    try{
      const out=await postJson('/api/board/report',{
        todoId:id,
        status,
        message,
        conversationId:currentConvId(),
        notifyCoordinator,
      });
      if(out.todos)applyTodosSnapshot(out.todos);
      reportingId=null;
      renderBoard(true);
      showBanner(out.notified?t('boardDigestSent'):statusLabel(status),false,2400);
    }catch(err){
      showBanner(err?.message||t('boardActionFailed'),true,4000);
      actionBtn.disabled=false;
    }
    return;
  }
  if(action==='toggle-reports'){
    if(expandedReports.has(id))expandedReports.delete(id);
    else expandedReports.add(id);
    renderBoard(true);
  }
});

$('board-task-list')?.addEventListener('keydown',(e)=>{
  if(e.isComposing)return;
  if(e.key==='Escape'&&(editingId||dispatchingId||reportingId)){
    e.preventDefault();
    editingId=null;dispatchingId=null;dispatchSpawnMode=false;reportingId=null;
    renderBoard(true);
  }else if(e.key==='Enter'&&e.target?.matches?.('input[type=text]')){
    const drawer=e.target.closest('[data-drawer]');
    if(!drawer)return;
    e.preventDefault();
    const kind=drawer.dataset.drawer;
    const btn=drawer.querySelector(kind==='edit'?'[data-card-action="save-edit"]':(kind==='dispatch'?'[data-card-action="confirm-dispatch"]':'[data-card-action="confirm-report"]'));
    btn?.click();
  }
});

$('board-feed-list')?.addEventListener('click',(e)=>{
  const btn=e.target?.closest?.('[data-jump-conv]');
  if(btn?.dataset?.jumpConv)openConversation(btn.dataset.jumpConv);
});

// === Refresh & Lifecycle ===

function refreshBusy(busy){
  const button=$('refresh-button');button.setAttribute('aria-busy',String(busy));button.setAttribute('aria-disabled',String(busy));
  button.dataset.i18nAria=busy?'refreshing':'refreshStats';button.title=t(button.dataset.i18nAria);button.setAttribute('aria-label',button.title);
}
function refreshManually(){
  if(manualRequest)return;
  refreshBusy(true);const started=performance.now();
  manualRequest=(async()=>{
    try{if(pending)await refreshRequest;await refresh(true);}
    finally{
      const remaining=250-(performance.now()-started);
      if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
      refreshBusy(false);manualRequest=null;
    }
  })();
}
async function refreshBoard(force = false){
  try{
    const params=new URLSearchParams();
    const cid=currentConvId();
    if(cid)params.set('conversationId',cid);
    if(force)params.set('force','1');
    const res=await transport()(`/api/board?${params}`,{cache:'no-store'});
    if(!res.ok)return;
    const data=await res.json();
    if(data?.todos)applyTodosSnapshot(data.todos);
    if(Array.isArray(data?.conversations))conversations=data.conversations;
    conversationsAvailable=Boolean(data?.conversationsAvailable);
    renderBoard(force);
  }catch{
    // Board fetch is best-effort alongside metrics poll (e.g. fixture tests mocking only /api/metrics).
  }
}
function refresh(force = false) {
  if (pending) return refreshRequest;
  pending = true;
  refreshRequest=(async()=>{
  try {
    const params = new URLSearchParams();
    if (host?.conversationId) params.set('conversationId',host.conversationId);
    params.set('omitTodos','1');
    if (force) params.set('force','1');
    const [metricsResp] = await Promise.all([
      transport()(`/api/metrics?${params}`,{cache:'no-store'}),
      refreshBoard(force),
    ]);
    if (!metricsResp.ok) throw new Error(t('panelUnavailable'));
    const value = await metricsResp.json();
    if (!['live','stale','offline'].includes(value.connection)) throw new Error(t('invalidData'));
    snapshot = value;
    if(value.todos){applyTodosSnapshot(value.todos);renderBoard(false);}
    if(Object.hasOwn(value,'theme'))themeController.setHostTheme(value.theme);
    if(value.preferences)preferences.sync(value.preferences);
    serverOffset = Date.parse(value.serverTime) - Date.now();
    if (!Number.isFinite(serverOffset)) serverOffset = 0;
    render();
  } catch (error) {
    if (snapshot) { snapshot.connection = 'stale'; snapshot.error = error.message; render(); }
    else { $('health-note').textContent = language.errorMessage(error.message); $('health-note').classList.add('warning'); }
  } finally {
    pending = false; refreshRequest=null;
    clearTimeout(timer); timer = setTimeout(refresh, document.hidden ? 10000 : 2200);
  }
  })();
  return refreshRequest;
}
$('quota-group').addEventListener('change', event => { selectedGroup = event.target.value; localSet('ag-pulse-group',selectedGroup); render(); });
$('refresh-button').addEventListener('click', refreshManually);
languagePicker=language.mountLanguagePicker({button:$('language-toggle'),parent:document.body,choose:value=>preferences.choose(value)});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
let countdownTimer = setInterval(updateCountdowns, 1000);
window.addEventListener('pagehide',()=>{clearTimeout(timer);clearTimeout(boardBannerTimer);clearInterval(countdownTimer);countdownTimer=null;preferences.dispose();languagePicker.close(false);});
window.addEventListener('pageshow',event=>{if(event.persisted){preferences=connectPreferences();if(!countdownTimer)countdownTimer=setInterval(updateCountdowns,1000);refresh();}});
localize();
showView(activeView);
showCard('speed');
refresh();
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initPanel,{once:true});
else initPanel();

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { MetricsStore } from './store.mjs';
import { DesktopUsage } from './usage.mjs';
import { loadSidecarSdk } from './sdk.mjs';
import { RuntimeUi, makeRendererSource } from '../../compat/runtime-ui.mjs';
import { platformPaths } from '../../compat/platform.mjs';
import { PreferencesStore } from '../../compat/preferences.mjs';
import { TodoStore, safeTodoErrorMessage } from '../../compat/todos.mjs';
import { SidecarOwner } from '../../compat/sidecar-owner.mjs';
import { readHostTheme } from '../../compat/host-theme.mjs';
import { panelAppSource,panelPageSource } from './panel-source.mjs';
import { AppUpdater, releaseRuntimeDirectory } from './updater.mjs';
import { TitleRenamer } from './title-renamer.mjs';
import { ConversationBroker, safeBoardErrorMessage } from './conversations.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// The host starts this sidecar in sidecars/panel. Windows holds the process's
// current directory open; release that handle before an update renames sidecars.
try { releaseRuntimeDirectory(join(HERE,'..','..')); } catch {}
const createTheme=createRequire(import.meta.url)('../../compat/theme.cjs');
const themeCss=()=>createTheme().css(':root');
const paths=platformPaths();
const ownership=process.env.ANTIGRAVITY_SIDECAR_WEB_PORT?new SidecarOwner(paths.data):null;
let settingsCache={},settingsAt=-Infinity;
const owns=()=>(!ownership||ownership.owns())&&settingsCache.enabled!==false;
const store = new MetricsStore(undefined,{owns});
const usage=new DesktopUsage(store,undefined,{host:'app',owns});
store.onTrajectory=async(scope,id,raw)=>{if(!ownership||await ownership.isOwner())await usage.ingest(scope,id,raw);};
const preferences=new PreferencesStore();
const todoStore=new TodoStore({owns:()=>ownership?ownership.isOwner():true});
const broker=new ConversationBroker({resolveEndpoint:()=>store.client?.server||null});
const titleRenamer=new TitleRenamer({client:store.client,dataDir:paths.data,owns});
const updater=new AppUpdater({pluginDir:join(HERE,'..','..'),dataDir:paths.data});
let activeTurnAt=0;
const GUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cleanConvId=raw=>typeof raw==='string'&&GUID_RE.test(raw.trim())?raw.trim().toLowerCase():null;
const compactTodosForMetrics=snap=>{
  if(!snap||typeof snap!=='object'||!Array.isArray(snap.items))return snap;
  return {
    ...snap,
    trash:[],
    events:[],
    items:snap.items.map(item=>({
      ...item,
      reports:Array.isArray(item.reports)?item.reports.slice(0,1):[],
    })),
  };
};
const todosMatch=(todos,input)=>Boolean(todos?.today)&&!todos.error&&todos.today===input?.todosToday&&
  Number.isSafeInteger(todos.revision)&&(input.todosRevision===todos.revision||input.todosRevision===String(todos.revision));
const boardSnapshot=async(input={})=>{
  const [todos,convRes]=await Promise.all([
    todoStore.snapshot(),
    broker.listConversations({force:input?.force===true||input?.force==='1'}),
  ]);
  return {
    ...(todosMatch(todos,input)?{todosUnchanged:true}:{todos}),
    conversations:convRes.conversations,
    conversationsAvailable:convRes.available,
    capabilities:broker.capabilities(),
    currentConversationId:cleanConvId(input?.conversationId),
  };
};
const metrics = async input => {
  if(ownership&&!await ownership.isOwner())throw Error('Sidecar ownership changed');
  const s=runtimeSettings();
  const base=await store.snapshot(input);if(input?.usageSync===true)void usage.sync(true);
  if(s.autoChineseTitle!==false)titleRenamer.maybeSync(input?.conversationId);
  if(base?.speed?.status==='CASCADE_RUN_STATUS_RUNNING')activeTurnAt=Date.now();
  let todosExtra={};
  if(input?.omitTodos!==true){
    const rawTodos=await todoStore.snapshot();
    todosExtra=todosMatch(rawTodos,input)?{todosUnchanged:true}:{todos:compactTodosForMetrics(rawTodos)};
  }
  return {...base,...todosExtra,hostLocalization:s.hostLocalization!==false,usage:await usage.snapshot({sync:input?.usageSync===true}),preferences:await preferences.snapshot(),theme:await readHostTheme(),integration:integration.health};
};
const usageSource=()=>{const s=readFileSync(join(HERE,'..','..','compat','usage-ui.cjs'),'utf8');return `window.__agPulseUsageFactory=(${s.slice(s.indexOf('module.exports = ')+17).trim().replace(/;$/,'')});`;};
const updateSource=()=>{const s=readFileSync(join(HERE,'..','..','compat','update-ui.cjs'),'utf8');return `window.__agPulseUpdateFactory=(${s.slice(s.indexOf('module.exports = ')+17).trim().replace(/;$/,'')});`;};
const hostI18nSource=()=>{const s=readFileSync(join(HERE,'..','..','compat','host-i18n.cjs'),'utf8');return `window.__agPulseHostI18nFactory=(${s.slice(s.indexOf('module.exports = ')+17).trim().replace(/;$/,'')});`;};
const staticFiles = { '/': ['index.html', 'text/html'], '/styles.css': ['styles.css', 'text/css'], '/format.mjs': ['format.mjs', 'text/javascript'] };
const inlineSource=()=>{
  const file=readFileSync(join(HERE,'..','..','compat','inline-widget.cjs'),'utf8');
  const i18n=readFileSync(join(HERE,'..','..','compat','i18n.cjs'),'utf8');
  const theme=readFileSync(join(HERE,'..','..','compat','theme.cjs'),'utf8');
  const extract=s=>s.slice(s.indexOf('module.exports = ')+'module.exports = '.length).trim().replace(/;$/,'');
  return updateSource()+usageSource()+hostI18nSource()+`window.__agPulseI18nFactory=(${extract(i18n)});window.__agPulseThemeFactory=(${extract(theme)});(${extract(file)})();`;
};
const i18nModule=()=>{const s=readFileSync(join(HERE,'..','..','compat','i18n.cjs'),'utf8');return 'export const createI18n='+s.slice(s.indexOf('module.exports = ')+'module.exports = '.length);};
const themeModule=()=>{const s=readFileSync(join(HERE,'..','..','compat','theme.cjs'),'utf8');return 'export const createTheme='+s.slice(s.indexOf('module.exports = ')+'module.exports = '.length);};
const runtimeSettings = () => {
  if(Date.now()-settingsAt<1000)return settingsCache;
  let settings = {};
  try { settings = JSON.parse(readFileSync(paths.settings,'utf8').replace(/^\uFEFF/,'')); } catch {}
  try { if (JSON.parse(readFileSync(paths.pluginConfig,'utf8').replace(/^\uFEFF/,'')).plugins?.['antigravity-pulse']?.enabled === false) settings.enabled = false; } catch {}
  settingsCache=settings;settingsAt=Date.now();return settings;
};
const integration = new RuntimeUi({
  // Composer identity is authoritative. Unknown/new inline inputs request quota
  // only; SDK/HTTP panels keep the store's automatic most-recent selection.
  snapshot: input => metrics({...input,selectLatest:false}),
  preferences,
  updater,
  todos: input => todoStore.apply(input),
  owner:ownership?.token,owns:()=>ownership?ownership.isOwner():true,
  source: makeRendererSource(readFileSync(join(HERE,'..','..','compat','i18n.cjs'),'utf8'),readFileSync(join(HERE,'..','..','compat','inline-widget.cjs'),'utf8'),readFileSync(join(HERE,'..','..','compat','theme.cjs'),'utf8'),ownership?.token,ownership?.startedAt,updateSource()+usageSource()+hostI18nSource()),
  dataDir: paths.data,
  enabled: () => { const s = runtimeSettings(); return s.enabled !== false && s.inline !== false && s.mode !== 'legacy'; },
});

if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
  const { SidecarApp, Response } = await loadSidecarSdk();
  if(!await ownership.claim())process.exit(0);
  const app = new SidecarApp();
  for (const [path, [file, type]] of Object.entries(staticFiles)) app.api(path, () => new Response(path==='/'?panelPageSource():readFileSync(join(HERE, file), 'utf8'), { contentType: type,headers:{'Cache-Control':'no-store'} }), 'GET');
  app.page('/app.js',()=>new Response(panelAppSource(),{contentType:'application/javascript',headers:{'Cache-Control':'no-store'}}));
  app.page('/i18n.js',i18nModule);
  app.page('/theme.js',themeModule);
  app.api('/theme.css',()=>new Response(themeCss(),{contentType:'text/css'}),'GET');
  app.api('/api/metrics', data => metrics({ conversationId: data.conversationId || null, force: data.force === true || data.force === '1', omitTodos: data.omitTodos === true || data.omitTodos === '1' }), 'GET');
  app.api('/api/integration', () => integration.health, 'GET');
  app.api('/api/preferences',()=>preferences.snapshot(),'GET');
  app.api('/api/preferences',async data=>{try{return await preferences.set(data);}catch{return new Response(JSON.stringify({error:'Language preference could not be saved'}),{status:400,contentType:'application/json'});}},'POST');
  app.api('/api/todos',()=>todoStore.snapshot(),'GET');
  app.api('/api/todos',async data=>{try{if(runtimeSettings().enabled===false)return new Response(JSON.stringify({error:'Plugin disabled'}),{status:403,contentType:'application/json'});if(Buffer.byteLength(JSON.stringify(data??null))>65536)return new Response(JSON.stringify({error:'Todo payload too large'}),{status:413,contentType:'application/json'});return await todoStore.apply(data);}catch(err){return new Response(JSON.stringify({error:safeTodoErrorMessage(err)}),{status:400,contentType:'application/json'});}},'POST');
  const guardBoardGet=async(fn)=>{
    if(runtimeSettings().enabled===false)return new Response(JSON.stringify({error:'Plugin disabled'}),{status:403,contentType:'application/json'});
    if(ownership&&!await ownership.isOwner())return new Response(JSON.stringify({error:'Sidecar ownership changed'}),{status:409,contentType:'application/json'});
    return fn();
  };
  app.api('/api/board',data=>guardBoardGet(()=>boardSnapshot(data)),'GET');
  app.api('/api/conversations',data=>guardBoardGet(()=>broker.listConversations({force:data?.force===true||data?.force==='1'})),'GET');
  const guardBoardPost=async(data,fn)=>{
    try{
      if(runtimeSettings().enabled===false)return new Response(JSON.stringify({error:'Plugin disabled'}),{status:403,contentType:'application/json'});
      if(ownership&&!await ownership.isOwner())return new Response(JSON.stringify({error:'Sidecar ownership changed'}),{status:409,contentType:'application/json'});
      if(Buffer.byteLength(JSON.stringify(data??null))>65536)return new Response(JSON.stringify({error:'Board payload too large'}),{status:413,contentType:'application/json'});
      return await fn();
    }catch(err){
      return new Response(JSON.stringify({error:safeBoardErrorMessage(err)}),{status:400,contentType:'application/json'});
    }
  };
  app.api('/api/board/dispatch',data=>guardBoardPost(data,()=>broker.dispatchTodo({todoStore,input:data})),'POST');
  app.api('/api/board/dispatch-auto',data=>guardBoardPost(data,()=>broker.dispatchAutonomousBatch({todoStore,input:data})),'POST');
  app.api('/api/board/report',data=>guardBoardPost(data,()=>broker.reportTodo({todoStore,input:data})),'POST');
  app.api('/api/board/accept',data=>guardBoardPost(data,()=>broker.acceptTodo({todoStore,input:data})),'POST');
  app.api('/api/board/digest',data=>guardBoardPost(data,()=>broker.sendDigestToCoordinator({todoStore,input:data})),'POST');
  app.run();
  integration.start();
  let shuttingDown = false;
  const shutdown=async()=>{
    if (shuttingDown) return;
    shuttingDown = true;
    updater.stopAutoUpdate?.();
    usage.dispose();store.dispose();
    const exitTimer=setTimeout(()=>process.exit(0),2000);exitTimer.unref();
    await integration.stop();ownership.stop();process.exit(0);
  };
  ownership.watch(shutdown);
  updater.onReload=()=>void shutdown();
  updater.startAutoUpdate?.({
    isEnabled:()=>{const s=runtimeSettings();return s.enabled!==false&&s.autoUpdate!==false;},
    isBusy:()=>Date.now()-activeTurnAt<6000,
  });
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => {
    void shutdown();
  });
} else {
  // A dependency-free local preview uses the same collector and frontend.
  const port = Number(process.env.AG_PULSE_PORT || 17891);
  const server = createServer(async (req, res) => {
    const host = req.headers.host || '';
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { res.writeHead(403); res.end(); return; }
    let url;
    try { url = new URL(req.url || '/', `http://${host}`); }
    catch { res.writeHead(400); res.end(); return; }
    if (url.pathname === '/api/preferences') {
      const sameOrigin=req.headers.origin===`http://${host}`;
      if(req.headers.origin&&!sameOrigin){res.writeHead(403);res.end();return;}
      res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
      if(req.method==='GET'){res.end(JSON.stringify(await preferences.snapshot()));return;}
      if(req.method==='POST'&&sameOrigin&&String(req.headers['content-type']).startsWith('application/json')){
        let body='';
        try {for await(const chunk of req){body+=chunk;if(body.length>1024)throw new Error('Preference payload too large');}
          res.end(JSON.stringify(await preferences.set(JSON.parse(body))));
        }catch{res.writeHead(400);res.end(JSON.stringify({error:'Language preference could not be saved'}));}
        return;
      }
      res.writeHead(405);res.end();return;
    }
    if (url.pathname === '/api/todos') {
      const sameOrigin=req.headers.origin===`http://${host}`;
      if(req.headers.origin&&!sameOrigin){res.writeHead(403);res.end();return;}
      res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
      if(req.method==='GET'){res.end(JSON.stringify(await todoStore.snapshot()));return;}
      if(req.method==='POST'&&sameOrigin&&String(req.headers['content-type']).startsWith('application/json')){
        const chunks=[];let size=0;
        try {for await(const chunk of req){const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=buf.length;if(size>65536)throw new Error('Todo payload too large');chunks.push(buf);}
          res.end(JSON.stringify(await todoStore.apply(JSON.parse(Buffer.concat(chunks).toString('utf8')))));
        }catch(err){res.writeHead(400);res.end(JSON.stringify({error:err?.message==='Todo payload too large'?err.message:safeTodoErrorMessage(err)}));}
        return;
      }
      res.writeHead(405);res.end();return;
    }
    if (url.pathname === '/api/board/dispatch' || url.pathname === '/api/board/dispatch-auto' || url.pathname === '/api/board/report' || url.pathname === '/api/board/accept' || url.pathname === '/api/board/digest') {
      const sameOrigin=req.headers.origin===`http://${host}`;
      if(req.headers.origin&&!sameOrigin){res.writeHead(403);res.end();return;}
      res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','application/json; charset=utf-8');
      if(req.method==='POST'&&sameOrigin&&String(req.headers['content-type']).startsWith('application/json')){
        const chunks=[];let size=0;
        try {
          for await(const chunk of req){const buf=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=buf.length;if(size>65536)throw new Error('Board payload too large');chunks.push(buf);}
          const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const out=url.pathname==='/api/board/dispatch'?await broker.dispatchTodo({todoStore,input:data})
            :url.pathname==='/api/board/dispatch-auto'?await broker.dispatchAutonomousBatch({todoStore,input:data})
            :url.pathname==='/api/board/report'?await broker.reportTodo({todoStore,input:data})
            :url.pathname==='/api/board/accept'?await broker.acceptTodo({todoStore,input:data})
            :await broker.sendDigestToCoordinator({todoStore,input:data});
          res.end(JSON.stringify(out));
        }catch(err){res.writeHead(400);res.end(JSON.stringify({error:safeBoardErrorMessage(err)}));}
        return;
      }
      res.writeHead(405);res.end();return;
    }
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (url.pathname === '/api/board') {
      if (req.headers.origin && req.headers.origin !== `http://${host}`) { res.writeHead(403); res.end(); return; }
      try {
        const data=await boardSnapshot(Object.fromEntries(url.searchParams));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(data));
      }
      catch { res.writeHead(500); res.end('{"error":"Blackboard unavailable"}'); }
      return;
    }
    if (url.pathname === '/api/conversations') {
      if (req.headers.origin && req.headers.origin !== `http://${host}`) { res.writeHead(403); res.end(); return; }
      try { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(await broker.listConversations({ force: url.searchParams.get('force') === '1' }))); }
      catch { res.writeHead(500); res.end('{"error":"Conversations unavailable"}'); }
      return;
    }
    if (url.pathname === '/api/metrics') {
      if (req.headers.origin && req.headers.origin !== `http://${host}`) { res.writeHead(403); res.end(); return; }
      try { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(await metrics({ conversationId: url.searchParams.get('conversationId'), force: url.searchParams.get('force') === '1', omitTodos: url.searchParams.get('omitTodos') === '1' }))); }
      catch { res.writeHead(500); res.end('{"error":"数据暂时不可用"}'); }
      return;
    }
    if (url.pathname === '/api/integration') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(integration.health)); return; }
    if (url.pathname === '/preload.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end('// Standalone preview: no host bridge.'); return; }
    if(url.pathname==='/i18n.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});res.end(i18nModule());return;}
    if(url.pathname==='/theme.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});res.end(themeModule());return;}
    if(url.pathname==='/theme.css'){res.writeHead(200,{'Content-Type':'text/css; charset=utf-8'});res.end(themeCss());return;}
    if(url.pathname==='/inline-widget.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});res.end(inlineSource());return;}
    if(url.pathname==='/app.js'){res.writeHead(200,{'Content-Type':'text/javascript; charset=utf-8'});res.end(panelAppSource());return;}
    if(url.pathname.startsWith('/toolbar-preview')){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(readFileSync(join(HERE,'toolbar-preview.html')));return;}
    const file = staticFiles[url.pathname];
    if (!file) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': `${file[1]}; charset=utf-8` }); res.end(url.pathname==='/'?panelPageSource():readFileSync(join(HERE, file[0])));
  });
  server.listen(port, '127.0.0.1', () => console.log(`Antigrative Dashboard: http://127.0.0.1:${port}`));
}

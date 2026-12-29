// The plugin owns this adapter. App upgrades never need to preserve app.asar edits.
import { readFile, mkdir, writeFile, rename, unlink } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { platformPaths } from './platform.mjs';
import { createHash, randomUUID } from 'node:crypto';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A previous sidecar may outlive a desktop update. Use a distinct protocol
// binding so its older collector cannot answer the current widget's requests.
const BINDING = '__agPulseRuntimeCallV4';
const offline = message => ({ connection: 'offline', error: message, speed: null, groups: [] });

export function validTarget(target, port) {
  try {
    const page = new URL(target.url), ws = new URL(target.webSocketDebuggerUrl);
    return target.type === 'page' && ['http:', 'https:'].includes(page.protocol) && LOOPBACK.has(page.hostname)
      && ws.protocol === 'ws:' && LOOPBACK.has(ws.hostname) && Number(ws.port) === port;
  } catch { return false; }
}

export function validatedInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid metrics request');
  if (value.conversationId != null && !GUID.test(value.conversationId)) throw new Error('Invalid conversation ID');
  const result = { conversationId: value.conversationId || null, force: value.force === true };
  if (typeof value.hostGenerating === 'boolean') result.hostGenerating = value.hostGenerating;
  if (Number.isSafeInteger(value.domRunningSubagents) && value.domRunningSubagents > 0 && value.domRunningSubagents <= 128) {
    result.domRunningSubagents = value.domRunningSubagents;
  }
  if (Number.isSafeInteger(value.domRunningTasks) && value.domRunningTasks > 0 && value.domRunningTasks <= 128) {
    result.domRunningTasks = value.domRunningTasks;
  }
  // Historical usage import is an explicit, user-visible action. It must not
  // be started by the high-frequency inline metrics poll.
  if (value.usageSync === true) result.usageSync = true;
  if (Number.isSafeInteger(value.todosRevision) && value.todosRevision >= 0) result.todosRevision = value.todosRevision;
  if (typeof value.todosToday === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.todosToday)) result.todosToday = value.todosToday;
  if (Array.isArray(value.extraConversationIds)) {
    const extra = value.extraConversationIds
      .filter(id => typeof id === 'string' && GUID.test(id))
      .map(id => id.toLowerCase())
      .slice(0, 4);
    if (extra.length) result.extraConversationIds = extra;
  }
  return result;
}

function jsonGet(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: 'GET' }, res => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; if (body.length > 1048576) req.destroy(new Error('Discovery response too large')); });
      res.on('end', () => { try { if (res.statusCode !== 200) throw new Error('Renderer discovery unavailable'); resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    });
    req.on('error', reject); req.setTimeout(2000, () => req.destroy(new Error('Renderer discovery timeout'))); req.end();
  });
}

export async function discoverTargets(profile) {
  const text = await readFile(join(profile, 'DevToolsActivePort'), 'utf8');
  if (text.length > 1024) throw new Error('Invalid renderer discovery file');
  const port = Number(text.split(/\r?\n/)[0]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid renderer port');
  const targets = await jsonGet(port, '/json/list');
  if (!Array.isArray(targets)) throw new Error('Invalid renderer discovery response');
  return targets.filter(target => validTarget(target, port));
}

export class CdpConnection {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, timeout = 5000, onEvent = () => {}, onClose = () => {} } = {}) {
    this.url = url; this.WebSocketImpl = WebSocketImpl; this.timeout = timeout; this.onEvent = onEvent; this.onClose = onClose;
    this.pending = new Map(); this.nextId = 0; this.closed = false;
  }
  async open() {
    if (!this.WebSocketImpl) throw new Error('This Node runtime has no WebSocket support');
    this.ws = new this.WebSocketImpl(this.url);
    this.ws.addEventListener('message', event => {
      try {
        if (typeof event.data !== 'string' || event.data.length > 2097152) return;
        const message = JSON.parse(event.data);
        if (message.id) {
          const item = this.pending.get(message.id); if (!item) return;
          this.pending.delete(message.id); clearTimeout(item.timer);
          if (message.error) item.reject(new Error('Renderer command failed: ' + message.error.code)); else item.resolve(message.result || {});
        } else if (message.method) this.onEvent(message);
      } catch { /* Ignore unrelated/malformed renderer events, without logging page data. */ }
    });
    this.ws.addEventListener('close', () => this.disconnect());
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.close(); reject(new Error('Renderer connection timeout')); }, this.timeout);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); this.close(); reject(new Error('Renderer connection failed')); }, { once: true });
    });
    return this;
  }
  command(method, params = {}) {
    if (this.closed || this.ws?.readyState !== 1) return Promise.reject(new Error('Renderer disconnected'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Renderer command timeout')); }, this.timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('Renderer disconnected')); }
    this.pending.clear(); this.onClose();
  }
  close() { this.disconnect(); this.ws?.close(); }
}

// Only sanitized metrics cross the bridge. No API credential or conversation text is exposed.
function rendererBridge(binding) {
  if (window !== window.top) return;
  if (window.__agPulseRuntimeBridge?.binding === binding && window.agPulseHost) return;
  try { window.__agPulseRuntimeBridge?.dispose(); } catch {}
  const pending = new Map(); let sequence = 0;
  const empty = () => ({ connection: 'offline', error: '等待 Antigrative Dashboard 重新连接', speed: null, groups: [], enabled: false });
  const call = (type, input) => new Promise(resolve => {
    if (pending.size >= 8) { resolve(empty()); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); resolve(empty()); }, 15000);
    pending.set(id, { resolve, timer });
    try { window[binding](JSON.stringify({ id, type, input })); } catch { clearTimeout(timer); pending.delete(id); resolve(empty()); }
  });
  window.__agPulseRuntimeBridge = {
    binding,
    resolve(id, result) { const item = pending.get(id); if (!item) return; clearTimeout(item.timer); pending.delete(id); item.resolve(result); },
    reconnect() { for(const item of pending.values()){clearTimeout(item.timer);item.resolve({connection:'offline',error:'等待 Antigrative Dashboard 重新连接',speed:null,groups:[]});}pending.clear(); },
    dispose() { for (const item of pending.values()) { clearTimeout(item.timer); item.resolve(empty()); } pending.clear(); delete window.__agPulseRuntimeBridge; },
  };
  window.agPulseHost = {
    getMetrics: input => call('metrics', input),
    updatePlugin: input => call('update', input),
    getPreferences: () => call('preferences', {}),
    setPreferences: input => call('preferences', input),
    taskAction: input => call('task-action', input),
    todoAction: input => call('todos', input),
    report: input => { void call('diagnostic', input); },
  };
}

export function makeRendererSource(i18n, widget, theme = '', owner = null, generation = 0, extraSource = '') {
  const extract = source => {
    const prefix = 'module.exports = ', index = source.indexOf(prefix);
    if (index < 0) throw new Error('Widget source format changed');
    return source.slice(index + prefix.length).trim().replace(/;$/, '');
  };
  const version = createHash('sha256').update(i18n + widget + theme + extraSource + rendererBridge.toString()+JSON.stringify(owner)).digest('hex');
  const upgrade = 'if(window.__agPulseRuntimeVersion!==' + JSON.stringify(version) + '){try{window.__agPulseDispose?.();}catch(e){}try{window.__agPulseRuntimeBridge?.dispose();}catch(e){}delete window.agPulseHost;delete window.__agPulseInlineInstalled;window.__agPulseRuntimeVersion=' + JSON.stringify(version) + ';}';
  const binding=owner?BINDING+'_'+owner.replaceAll('-',''):BINDING;
  const rank=JSON.stringify([generation,owner||'']);
  const code='(function(){const r='+rank+',c=window.__agPulseRuntimeRank;if(Array.isArray(c)&&(c[0]>r[0]||(c[0]===r[0]&&c[1]>r[1])))return;' + upgrade + 'window.__agPulseRuntimeOwner='+JSON.stringify(owner)+';window.__agPulseRuntimeRank='+rank+';' + '(' + rendererBridge.toString() + ')('+JSON.stringify(binding)+');window.__agPulseI18nFactory=(' + extract(i18n) + ');'
    + (theme ? 'window.__agPulseThemeFactory=(' + extract(theme) + ');' : '') + extraSource + '(' + extract(widget) + ')();})();';
  return code;
}

export class RuntimeUi {
  constructor({ snapshot, source, profile = platformPaths().profile,
    dataDir, preferences, updater=null, taskAction=null, todos=null, owner=null, owns=async()=>true, enabled = async () => true, discover = discoverTargets, targetOrigin = target => new URL(target.url).origin, connect = (url, options) => new CdpConnection(url, options), interval = 3000 } = {}) {
    this.snapshot = snapshot; this.source = source; this.profile = profile; this.dataDir = dataDir; this.enabled = enabled;
    this.discover = discover; this.connect = connect; this.interval = interval; this.sessions = new Map(); this.running = false;
    this.targetOrigin=targetOrigin;
    this.health = { state: 'waiting', mode: 'runtime', message: 'Waiting for the app renderer', windows: 0 };
    this.preferences=preferences;
    this.updater=updater;
    this.taskAction=taskAction;
    this.todos=todos;
    this.owner=owner;this.owns=owns;
    this.binding=owner?BINDING+'_'+owner.replaceAll('-',''):BINDING;
  }
  async setHealth(state, message) {
    const now = Date.now();
    const changed = this.health.state !== state || this.health.message !== message || this.health.windows !== this.sessions.size;
    this.health = { state, mode: 'runtime', message, windows: this.sessions.size, checkedAt: new Date(now).toISOString() };
    if (this.dataDir && (changed || now - (this._lastHealthWriteAt || 0) >= 30000) && await this.owns()) {
      const target = join(this.dataDir, 'integration-state.json');
      const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.dataDir, { recursive: true });
        await writeFile(tmp, JSON.stringify(this.health), 'utf8');
        await rename(tmp, target);
        this._lastHealthWriteAt = now;
      } catch {
        await unlink(tmp).catch(() => {});
        /* Read-only state reporting must not crash collection. */
      }
    }
  }
  async event(connection, message) {
    if(this.stopping||!await this.owns())return;
    const p = message.params || {};
    if(message.method==='Page.frameNavigated'&&p.frame&&!p.frame.parentId){
      const replaced=connection.frameId!==p.frame.id;
      connection.frameId=p.frame.id;connection.contexts.clear();connection.mounted=false;
      const trusted=p.frame.url===connection.origin||p.frame.url?.startsWith(connection.origin+'/');
      // With an unchanged frame ID, prior document contexts may not yet have
      // emitted their destruction events. Replay them on the next heartbeat.
      if(replaced&&trusted)for(const [id,context]of connection.contextCandidates)if(context.frameId===connection.frameId&&context.origin===connection.origin)connection.contexts.add(id);
      return;
    }
    if (message.method === 'Runtime.executionContextCreated') {
      if(p.context?.auxData?.isDefault){
        connection.contextCandidates.set(p.context.id,{frameId:p.context.auxData.frameId,origin:p.context.origin});
        if(connection.contextCandidates.size>32)connection.contextCandidates.delete(connection.contextCandidates.keys().next().value);
        if(p.context.auxData.frameId===connection.frameId&&p.context.origin===connection.origin)connection.contexts.add(p.context.id);
      }
      return;
    }
    if (message.method === 'Runtime.executionContextsCleared') { connection.contexts.clear();connection.contextCandidates.clear();connection.mounted=false;return; }
    if (message.method === 'Runtime.executionContextDestroyed') { connection.contexts.delete(p.executionContextId);connection.contextCandidates.delete(p.executionContextId);return; }
    if (message.method !== 'Runtime.bindingCalled' || p.name !== this.binding || !connection.contexts.has(p.executionContextId)) return;
    if (typeof p.payload !== 'string' || connection.inflight >= 8) return;
    if (p.payload.length > 4096) {
      if (p.payload.length <= 16384) {
        const idMatch = p.payload.match(/^\{"id":(\d+),/);
        const oversizedId = idMatch ? Number(idMatch[1]) : 0;
        if (Number.isSafeInteger(oversizedId) && oversizedId >= 1) {
          void connection.command('Runtime.evaluate', { expression: this.rendererGuard('window.__agPulseRuntimeBridge?.resolve(' + oversizedId + ',' + JSON.stringify({ error: 'Payload too large' }) + ')'), contextId: p.executionContextId }).catch(() => {});
        }
      }
      return;
    }
    let input;
    try { input = JSON.parse(p.payload); if (!Number.isSafeInteger(input.id) || input.id < 1) return; } catch { return; }
    connection.inflight++;
    try {
      let result = {};
      if (input.type === 'metrics') result = await this.enabled() ? await this.snapshot(validatedInput(input.input)) : { ...offline('Antigrative Dashboard 已停用'), enabled: false };
      else if(input.type==='update'&&this.updater){
        if(!await this.enabled())throw Error('Plugin disabled');
        result=await this.updater.request(input.input);
      }
      else if (input.type === 'preferences' && this.preferences) {
        const value=input.input;
        if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['language','languageGuideDismissed','usageGuideDismissed'].includes(key)))throw new Error('Invalid preferences request');
        result=Object.keys(value).length?await this.preferences.set(value):await this.preferences.get();
      }
      else if (input.type === 'task-action' && this.taskAction) {
        if (!await this.enabled()) throw Error('Plugin disabled');
        const value = input.input;
        if (!value || typeof value !== 'object' || Array.isArray(value) || value.action !== 'reinvoke' || typeof value.conversationId !== 'string' || !GUID.test(value.conversationId)) {
          throw new Error('Invalid task action');
        }
        result = await this.taskAction({ action: 'reinvoke', conversationId: value.conversationId.toLowerCase() });
      }
      else if (input.type === 'todos' && this.todos) {
        if (!await this.enabled()) throw Error('Plugin disabled');
        const value = input.input;
        if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.action !== 'string' || !['list', 'add', 'toggle', 'update', 'delete', 'restore', 'purge', 'emptyTrash', 'clearCompleted', 'setPriority', 'setStatus', 'setDueDate', 'rescheduleOverdue', 'assign', 'setCoordinator', 'report', 'accept'].includes(value.action)) {
          throw new Error('Invalid todo action');
        }
        result = await this.todos(value);
      }
      else if (input.type === 'diagnostic' && ['boot', 'mounted', 'mount-error'].includes(input.input?.stage)) {
        if (input.input.stage === 'mounted' && input.input.editorFound && input.input.composerFound) connection.mounted = true;
      } else return;
      if (JSON.stringify(result).length > 1048576) result = offline('Metrics response too large');
      if(this.stopping||!await this.owns())return;
      await connection.command('Runtime.evaluate', { expression: this.rendererGuard('window.__agPulseRuntimeBridge?.resolve(' + input.id + ',' + JSON.stringify(result) + ')'), contextId: p.executionContextId });
    } catch (err) {
      const safeTodoErrors = new Set(['Plugin disabled', 'Invalid todo action', 'Invalid todo request', 'Unsupported todo action', 'Todo title is required', 'Todo list is full', 'Todo ID is required', 'Todo item not found', 'Trash item not found', 'Invalid todo priority update', 'Invalid priority', 'Invalid todo status', 'Invalid todo tier', 'Invalid max retries', 'Verification command is required for verify-tier task', 'Invalid due date', 'Invalid conversation ID', 'Report message is required', 'Todos could not be read', 'Todos file is corrupted', 'Invalid todos schema', 'Todos could not be saved', 'Todo lock timed out', 'Sidecar ownership changed']);
      const failure = input.type === 'preferences'
        ? { error: 'Language preference could not be saved or read' }
        : input.type === 'todos'
          ? { error: safeTodoErrors.has(err?.message) ? err.message : 'Todos could not be updated' }
          : offline('等待 Antigrative Dashboard 重新连接');
      if(this.stopping||!await this.owns())return;
      try { await connection.command('Runtime.evaluate', { expression: this.rendererGuard('window.__agPulseRuntimeBridge?.resolve(' + input.id + ',' + JSON.stringify(failure) + ')'), contextId: p.executionContextId }); } catch { /* The next poll reconnects. */ }
    } finally { connection.inflight--; }
  }
  rendererGuard(expression){return this.owner?'if(window.__agPulseRuntimeOwner==='+JSON.stringify(this.owner)+'){'+expression+'}':expression;}
  async attach(target) {
    let connection;
    connection = this.connect(target.webSocketDebuggerUrl, { onEvent: message => { void this.event(connection, message); } });
    connection.origin = this.targetOrigin(target);
    connection.contexts = new Set();connection.contextCandidates=new Map(); connection.inflight = 0; connection.mounted = false;
    try {
      await connection.open();
      if(this.stopping||!await this.owns())throw new Error('Sidecar ownership changed');
      const frame = await connection.command('Page.getFrameTree'); connection.frameId = frame.frameTree?.frame?.id;
      if (!connection.frameId) throw new Error('Main renderer frame unavailable');
      await connection.command('Page.enable');
      await connection.command('Runtime.enable');
      await connection.command('Runtime.addBinding', { name: this.binding });
      const guardedSource = 'if (location.origin === ' + JSON.stringify(connection.origin) + ') {' + this.source + '}';
      connection.guardedSource = guardedSource;
      connection.script = (await connection.command('Page.addScriptToEvaluateOnNewDocument', { source: guardedSource })).identifier;
      if(this.stopping||!await this.owns()){await connection.command('Page.removeScriptToEvaluateOnNewDocument',{identifier:connection.script});throw new Error('Sidecar ownership changed');}
      const result = await connection.command('Runtime.evaluate', { expression: guardedSource });
      if (result.exceptionDetails) {
        console.error('[Widget init exceptionDetails]:', JSON.stringify(result.exceptionDetails));
        throw new Error('Widget initialization failed: ' + (result.exceptionDetails?.exception?.description || result.exceptionDetails?.text || 'unknown'));
      }
      return connection;
    } catch (error) {
      // CDP preloads outlive the socket; failed/aborted attachment must remove
      // its own script so it cannot run again after a later page navigation.
      try{if(connection.script)await connection.command('Page.removeScriptToEvaluateOnNewDocument',{identifier:connection.script});}catch{}
      try{if(this.owner)await connection.command('Runtime.removeBinding',{name:this.binding});}catch{}
      connection.close();throw error;
    }
  }
  async tick() {
    if (this.busy || this.stopping) return;
    this.busy = true;
    try {
      if(!await this.owns()){await this.detachAll();return;}
      if (!await this.enabled()) { await this.detachAll(); await this.setHealth('disabled', 'Dashboard is disabled'); return; }
      const targets = await this.discover(this.profile), active = new Set(targets.map(t => t.webSocketDebuggerUrl));
      this._missingPortLogged = false;
      if (this.stopping||!await this.owns()) return;
      for (const [url, connection] of this.sessions) if (!active.has(url) || connection.closed) { connection.close(); this.sessions.delete(url); }
      for (const target of targets) {
        const connection = this.sessions.get(target.webSocketDebuggerUrl);
        if (connection && connection.origin !== this.targetOrigin(target)) {
          try { if (connection.script) await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.script }); } catch {}
          try { if (this.owner) await connection.command('Runtime.removeBinding', { name: this.binding }); } catch {}
          connection.close();
          this.sessions.delete(target.webSocketDebuggerUrl);
        }
      }
      let lastAttachError = null;
      for (const target of targets) {
        if (!this.sessions.has(target.webSocketDebuggerUrl)) {
          try {
            this.sessions.set(target.webSocketDebuggerUrl, await this.attach(target));
          } catch (attachErr) {
            lastAttachError = attachErr;
          }
        }
      }
      if (lastAttachError && !this.sessions.size) throw lastAttachError;
      if (this.stopping||!await this.owns()) { await this.detachAll(); return; }
      for (const [url, connection] of this.sessions) {
        try {
          // Cold-start navigation may replace the top frame or lose its context
          // events while hooks still exist. Resynchronize on the same socket.
          if(!connection.contexts.size){
            const frame=await connection.command('Page.getFrameTree');connection.frameId=frame.frameTree?.frame?.id;
            connection.contextCandidates.clear();
            await connection.command('Runtime.disable');await connection.command('Runtime.enable');
            // Runtime.disable also removes binding subscriptions. Restore the
            // data channel and release old calls before normal polling resumes.
            await connection.command('Runtime.addBinding',{name:this.binding});
            await connection.command('Runtime.evaluate',{expression:this.rendererGuard('window.__agPulseRuntimeBridge?.reconnect?.();')});
          }
          const result = await connection.command('Runtime.evaluate', { returnByValue: true,
            expression: '({mounted:Boolean(document.getElementById("ag-pulse-status-bar")?.isConnected),installed:Boolean(window.__agPulseInlineInstalled),bridge:Boolean(window.__agPulseRuntimeBridge && window.agPulseHost'+(this.owner?' && window.__agPulseRuntimeBridge.binding==='+JSON.stringify(this.binding):'')+')})' });
          if(result.exceptionDetails)throw new Error('Renderer document is not ready');
          const status = result.result?.value;
          connection.mounted = status?.mounted === true;
          // Startup can swap the document between discovery and first injection.
          // Reinstall missing hooks rather than waiting forever for a composer.
          if (status && (!status.installed || !status.bridge)) {
            if(!await this.owns())break;
            const recovery = await connection.command('Runtime.evaluate', { expression: connection.guardedSource });
            if (recovery.exceptionDetails) throw new Error('Widget recovery failed');
          }
        } catch {
          // Navigation failures must not accumulate a preload on each retry.
          try{if(connection.script)await connection.command('Page.removeScriptToEvaluateOnNewDocument',{identifier:connection.script});}catch{}
          connection.close();this.sessions.delete(url);
        }
      }
      await this.setHealth([...this.sessions.values()].some(c => c.mounted) ? 'mounted' : this.sessions.size ? 'waiting-for-composer' : 'waiting',
        this.sessions.size ? 'Renderer connected; waiting for a conversation composer if needed' : 'Waiting for the app renderer');
    } catch (e) {
      if (e?.code === 'ENOENT' && String(e?.path || e?.message || '').includes('DevToolsActivePort')) {
        const msg = '未检测到 DevToolsActivePort：Antigravity 2.33.0+ 默认关闭了调试端口，请完整退出后使用 --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 启动（或运行 python3 manage.py launch --restart）以恢复状态栏、卡片与汉化。';
        if (!this._missingPortLogged) {
          this._missingPortLogged = true;
          console.warn('[RuntimeUi]', msg);
        }
        await this.setHealth('reconnecting', msg);
      } else {
        this._missingPortLogged = false;
        console.error('[RuntimeUi tick error]:', e);
        await this.setHealth('reconnecting', 'Inline connection unavailable: ' + (e?.message || e));
      }
    }
    finally { this.busy = false; }
  }
  async detachAll() {
    for (const connection of this.sessions.values()) {
      try {
        // A superseded process must not dispose the newer process's widget.
        if(await this.owns())await connection.command('Runtime.evaluate', { expression: this.rendererGuard('window.__agPulseDispose?.();window.__agPulseRuntimeBridge?.dispose();delete window.agPulseHost;') });
        if (connection.script) await connection.command('Page.removeScriptToEvaluateOnNewDocument', { identifier: connection.script });
        // Owner-specific bindings can be removed without affecting a new instance.
        if(this.owner||await this.owns())await connection.command('Runtime.removeBinding', { name: this.binding });
      } catch { /* A closed renderer has already removed its widget. */ }
      connection.close();
    }
    this.sessions.clear();
  }
  start() {
    if (this.running) return; this.running = true; this.stopping = false;
    void this.tick(); this.timer = setInterval(() => { void this.tick(); }, this.interval); this.timer.unref?.();
  }
  async stop() { this.running = false; this.stopping = true; clearInterval(this.timer); await this.detachAll(); }
}

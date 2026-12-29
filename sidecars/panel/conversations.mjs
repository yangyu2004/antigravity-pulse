// Loopback-only Antigravity ConversationService & agentapi broker for the shared blackboard.
import { request } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { endpointFromEnv } from './client.mjs';
import { diffCalendarDays, localDateString, MAX_ACTIVE_ITEMS } from '../../compat/todos.mjs';

const execFileAsync = promisify(execFile);
const CONV_SERVICE = '/product.v1.ConversationService/';
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MODEL_RE = /^[a-z0-9._:/-]{1,80}$/i;
const ASCII_TOKEN_RE = /^[\x21-\x7e]+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_CLI_PATH = '~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py';
const MAX_RPC_BYTES = 1024 * 1024;
const LIST_TTL_MS = 2500;

function assertLoopbackEndpoint(ep) {
  if (!ep || typeof ep !== 'object') return null;
  const host = typeof ep.host === 'string' && ep.host.trim() ? ep.host.trim().toLowerCase() : '127.0.0.1';
  const port = Number(ep.port);
  const csrf = typeof ep.csrf === 'string' ? ep.csrf.trim() : '';
  if (!LOOPBACK_HOSTS.has(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !csrf || !ASCII_TOKEN_RE.test(csrf)) {
    return null;
  }
  return { host, port, csrf };
}

const STATUS_LABELS_ZH = {
  todo: '待分配',
  in_progress: '进行中',
  review: '待验收',
  blocked: '阻塞',
  done: '已完成',
};

const TIER_LABELS_ZH = {
  auto: '⚡自主',
  verify: '🛡验真',
  human: '👤拍板',
};

const TIER_LABELS_EN = {
  auto: 'Auto',
  verify: 'Verify-gated',
  human: 'Human sign-off',
};

const SAFE_BOARD_ERRORS = new Set([
  'Invalid board request',
  'Plugin disabled',
  'Board payload too large',
  'Todo ID is required',
  'Todo item not found',
  'Todo changed',
  'Todo list is full',
  'Invalid conversation ID',
  'Invalid todo tier',
  'Invalid max retries',
  'Verification command is required for verify-tier task',
  'No autonomous tasks ready to dispatch',
  'Target conversation or new title is required',
  'Specify only one of target conversation or new title',
  'New conversation title is required',
  'Invalid model name',
  'Message is required',
  'Report message is required',
  'Invalid todo status',
  'Coordinator conversation is not set',
  'Antigravity conversation API unavailable',
  'Failed to create conversation',
  'Failed to send message to conversation',
  'Sidecar ownership changed',
]);

export function safeBoardErrorMessage(err) {
  const msg = typeof err?.message === 'string' ? err.message : '';
  return SAFE_BOARD_ERRORS.has(msg) ? msg : 'Blackboard action failed';
}

function cleanText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(collapsed).slice(0, maxLen).join('');
}

function normalizeConvId(raw) {
  return typeof raw === 'string' && GUID_RE.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

function conversationTitle(conv) {
  if (!conv || typeof conv !== 'object') return '';
  const title = cleanText(conv.annotations?.title || '', 80);
  if (title) return title;
  const summary = cleanText(conv.state?.summary || '', 80);
  if (summary) return summary;
  const id = normalizeConvId(conv.id);
  return id ? id.slice(0, 8) : '';
}

function normalizeConversation(conv) {
  const id = normalizeConvId(conv?.id);
  if (!id) return null;
  const runState = typeof conv?.state?.runState === 'string' ? conv.state.runState : 'RUN_STATE_IDLE';
  return {
    id,
    title: conversationTitle(conv),
    summary: cleanText(conv?.state?.summary || '', 120),
    runState,
    running: runState === 'RUN_STATE_RUNNING',
    projectId: typeof conv?.metadata?.projectId === 'string' ? cleanText(conv.metadata.projectId, 80) : '',
    pinned: Boolean(conv?.annotations?.pinned),
    updateTime: typeof conv?.state?.updateTime === 'string' ? conv.state.updateTime : '',
    createTime: typeof conv?.metadata?.createTime === 'string' ? conv.metadata.createTime : '',
  };
}

export function buildDispatchBrief({ item, instruction = '', coordinator = null, language = 'zh-CN', today = localDateString() }) {
  const extra = cleanText(instruction, 1000);
  const coordId = normalizeConvId(coordinator?.conversationId);
  const coordLabel = cleanText(coordinator?.title || '', 80) || (coordId ? coordId.slice(0, 8) : '');
  const overdueDays = (!item.done && item.dueDate && item.dueDate < today) ? (diffCalendarDays(item.dueDate, today) || 0) : 0;
  const verifyCmd = cleanText(item.verifyCmd || '', 500);
  const maxRetries = Number.isInteger(item.maxRetries) && item.maxRetries >= 1 ? item.maxRetries : 3;
  if (language === 'en') {
    const tierTag = item.tier && TIER_LABELS_EN[item.tier] ? ` | Tier: ${TIER_LABELS_EN[item.tier]}` : '';
    const lines = [
      `[Blackboard Dispatch][${item.id}] ${item.title}`,
      `Priority: ${item.priority || 'normal'}${item.group ? ` | Group: ${item.group}` : ''}${tierTag}`,
    ];
    if (item.dueDate) lines.push(`Due: ${item.dueDate}${overdueDays > 0 ? ` (OVERDUE by ${overdueDays}d)` : ''}`);
    if (item.note) lines.push(`Context: ${item.note}`);
    if (verifyCmd) lines.push(`Verification gate: ${verifyCmd} (auto-executed on --status done; circuit-breaks to blocked after ${maxRetries} failures)`);
    if (extra) lines.push(`Coordinator instruction: ${extra}`);
    if (coordId) lines.push(`Coordinator conversation: ${coordLabel} (${coordId})`);
    lines.push('');
    lines.push('When finished (or if blocked/ready for review), update the shared blackboard and ping the coordinator:');
    lines.push(`python3 ${DEFAULT_CLI_PATH} report ${item.id} --status done --message "<brief outcome>" --notify-coordinator`);
    if (item.tier === 'human') lines.push('Note: This task requires human sign-off and will enter review upon completion.');
    else lines.push('Use --status blocked or --status review when needed.');
    return lines.join('\n');
  }
  const tierTag = item.tier && TIER_LABELS_ZH[item.tier] ? ` | 分级：${TIER_LABELS_ZH[item.tier]}` : '';
  const lines = [
    `[黑板派发][${item.id}] ${item.title}`,
    `优先级：${item.priority || 'normal'}${item.group ? ` | 分组：${item.group}` : ''}${tierTag}`,
  ];
  if (item.dueDate) lines.push(`计划日期：${item.dueDate}${overdueDays > 0 ? `（⚠️ 已延期 ${overdueDays} 天）` : ''}`);
  if (item.note) lines.push(`任务说明：${item.note}`);
  if (verifyCmd) lines.push(`自动验真门禁：${verifyCmd}（回报 done 时自动执行，连续失败 ${maxRetries} 次自动熔断转 blocked）`);
  if (extra) lines.push(`总控补充指令：${extra}`);
  if (coordId) lines.push(`总控对话：${coordLabel} (${coordId})`);
  lines.push('');
  lines.push('执行完成后请直接运行下方命令回报共享黑板并通知总控：');
  lines.push(`python3 ${DEFAULT_CLI_PATH} report ${item.id} --status done --message "<简短结果>" --notify-coordinator`);
  if (item.tier === 'human') lines.push('注：本任务为【👤拍板】级，验真通过后将自动进入待验收（review），由总控/人类拍板归档。');
  else lines.push('如遇卡点或待总控验收，可将 --status 改为 blocked 或 review。');
  return lines.join('\n');
}

export function buildCoordinatorDigest({ todos, conversations = [], language = 'zh-CN', today = todos?.today || localDateString() }) {
  const items = Array.isArray(todos?.items) ? todos.items.filter(i => !i.done) : [];
  const convMap = new Map((conversations || []).map(c => [c.id, c]));
  const counts = todos?.statusCounts || {};
  const overdueItems = items
    .filter(i => i.dueDate && i.dueDate < today)
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate) || String(a.id).localeCompare(String(b.id)));
  const overdueSet = new Set(overdueItems.map(i => i.id));
  const otherItems = items.filter(i => !overdueSet.has(i.id));
  const ordered = [...overdueItems, ...otherItems].slice(0, 25);
  if (language === 'en') {
    const overdueTag = overdueItems.length ? ` · OVERDUE ${overdueItems.length}` : '';
    const lines = [
      `[Blackboard Digest · ${today}] Open: ${items.length}${overdueTag} (Unassigned ${counts.todo || 0} · In progress ${counts.in_progress || 0} · Review ${counts.review || 0} · Blocked ${counts.blocked || 0})`,
    ];
    for (const item of ordered) {
      const conv = item.assigneeConversationId ? convMap.get(item.assigneeConversationId) : null;
      const runTag = conv?.running ? ' [RUNNING]' : '';
      const who = item.assigneeConversationId ? ` -> ${conv?.title || item.assigneeTitle || item.assigneeConversationId.slice(0, 8)}${runTag}` : ' -> unassigned';
      const latest = item.reports?.[0]?.message ? ` | Latest: ${item.reports[0].message}` : '';
      const ov = (item.dueDate && item.dueDate < today) ? (diffCalendarDays(item.dueDate, today) || 0) : 0;
      const dueTag = ov > 0 ? `[OVERDUE ${ov}d · ${item.dueDate}] ` : (item.dueDate === today ? '[TODAY] ' : (item.dueDate ? `[${item.dueDate}] ` : ''));
      lines.push(`- ${dueTag}[${item.id}] (${item.status || 'todo'}/${item.priority}) ${item.title}${who}${latest}`);
    }
    lines.push('');
    lines.push(`Use \`python3 ${DEFAULT_CLI_PATH} dispatch <id> --to <conversation_id> --instruction "..."\` to assign/dispatch tasks.`);
    return lines.join('\n');
  }
  const overdueTag = overdueItems.length ? ` · ⚠️ 已延期 ${overdueItems.length} 项` : '';
  const lines = [
    `[共享黑板同步 · ${today}] 当前未完成 ${items.length} 项${overdueTag}（待分配 ${counts.todo || 0} · 进行中 ${counts.in_progress || 0} · 待验收 ${counts.review || 0} · 阻塞 ${counts.blocked || 0}）`,
  ];
  for (const item of ordered) {
    const conv = item.assigneeConversationId ? convMap.get(item.assigneeConversationId) : null;
    const runTag = conv?.running ? '[运行中]' : '';
    const who = item.assigneeConversationId ? ` -> ${conv?.title || item.assigneeTitle || item.assigneeConversationId.slice(0, 8)}${runTag}` : ' -> 未指派';
    const latest = item.reports?.[0]?.message ? ` | 最新汇报：${item.reports[0].message}` : '';
    const st = STATUS_LABELS_ZH[item.status || 'todo'] || item.status || '待分配';
    const ov = (item.dueDate && item.dueDate < today) ? (diffCalendarDays(item.dueDate, today) || 0) : 0;
    const dueTag = ov > 0 ? `[⚠️延期${ov}天 · ${item.dueDate}] ` : (item.dueDate === today ? '[今天] ' : (item.dueDate ? `[${item.dueDate}] ` : ''));
    lines.push(`- ${dueTag}[${item.id}] [${st}/${item.priority}] ${item.title}${who}${latest}`);
  }
  lines.push('');
  lines.push(`总控可用 \`python3 ${DEFAULT_CLI_PATH} conversations --json\` 查对话 ID，并用 \`python3 ${DEFAULT_CLI_PATH} dispatch <id> --to <对话ID> --instruction "..."\` 派活。`);
  return lines.join('\n');
}

export class ConversationBroker {
  constructor({ env = process.env, now = Date.now, rpc = null, execAgentApi = null, resolveEndpoint = null } = {}) {
    this.env = env;
    this.now = now;
    this._customRpc = rpc;
    this._customExec = execAgentApi;
    this._resolveEndpoint = resolveEndpoint;
    this._listCache = null;
    this._listAt = 0;
  }

  endpoint() {
    const fromEnv = assertLoopbackEndpoint(endpointFromEnv(this.env));
    if (fromEnv) return fromEnv;
    if (typeof this._resolveEndpoint === 'function') return assertLoopbackEndpoint(this._resolveEndpoint());
    return null;
  }

  capabilities() {
    const ep = this.endpoint();
    return {
      canList: Boolean(this._customRpc || ep),
      canCreate: Boolean(this._customRpc || ep),
      canDispatch: Boolean(this._customExec || ep),
    };
  }

  invalidateCache() {
    this._listCache = null;
    this._listAt = 0;
  }

  async _callRpc(method, body = {}) {
    if (this._customRpc) return this._customRpc(method, body);
    const ep = assertLoopbackEndpoint(this.endpoint());
    if (!ep) throw new Error('Antigravity conversation API unavailable');
    const payload = JSON.stringify(body);
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err, val) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(val);
      };
      const req = request({
        hostname: ep.host,
        port: ep.port,
        method: 'POST',
        path: CONV_SERVICE + method,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': ep.csrf,
          'Content-Length': Buffer.byteLength(payload),
        },
      }, res => {
        const chunks = [];
        let bytes = 0;
        res.on('error', () => done(new Error('Antigravity conversation API unavailable')));
        res.on('data', chunk => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          if (bytes > MAX_RPC_BYTES) {
            done(new Error('Antigravity conversation API unavailable'));
            req.destroy();
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (settled) return;
          if (res.statusCode && res.statusCode >= 400) {
            done(new Error('Antigravity conversation API unavailable'));
            return;
          }
          const text = Buffer.concat(chunks).toString('utf8').trim();
          try {
            done(null, text ? JSON.parse(text) : {});
          } catch {
            done(new Error('Antigravity conversation API unavailable'));
          }
        });
      });
      req.setTimeout(12000, () => {
        done(new Error('Antigravity conversation API unavailable'));
        req.destroy();
      });
      req.on('error', () => done(new Error('Antigravity conversation API unavailable')));
      req.end(payload);
    });
  }

  async listConversations({ pageSize = 50, includeArchived = false, force = false } = {}) {
    const cap = Math.max(1, Math.min(100, Number(pageSize) || 50));
    if (!force && !includeArchived && this._listCache && this.now() - this._listAt < LIST_TTL_MS) {
      return this._listCache;
    }
    try {
      const res = await this._callRpc('ListConversations', { pageSize: cap, includeArchived: Boolean(includeArchived) });
      const rows = Array.isArray(res?.conversations) ? res.conversations.map(normalizeConversation).filter(Boolean) : [];
      const out = { available: true, conversations: rows };
      if (!includeArchived) {
        this._listCache = out;
        this._listAt = this.now();
      }
      return out;
    } catch {
      return { available: false, conversations: [] };
    }
  }

  async getConversation(conversationId) {
    const id = normalizeConvId(conversationId);
    if (!id) return null;
    try {
      const raw = await this._callRpc('GetConversation', { conversationId: id });
      return normalizeConversation(raw);
    } catch {
      return null;
    }
  }

  async archiveConversation(conversationId) {
    const id = normalizeConvId(conversationId);
    if (!id) throw new Error('Invalid conversation ID');
    await this._callRpc('UpdateConversation', {
      conversationId: id,
      annotations: { archived: true },
    });
    this.invalidateCache();
    return { ok: true, conversationId: id };
  }

  async createConversation({ title, prompt, model = 'flash', projectId = '', tags = ['pulse-board'] }) {
    const cleanTitle = cleanText(title, 80);
    if (!cleanTitle) throw new Error('New conversation title is required');
    const cleanModel = typeof model === 'string' && SAFE_MODEL_RE.test(model.trim()) ? model.trim() : 'flash';
    const body = {
      title: cleanTitle,
      model: cleanModel,
      tags: Array.isArray(tags) ? tags.slice(0, 8).map(t => cleanText(t, 32)).filter(Boolean) : ['pulse-board'],
    };
    if (typeof prompt === 'string' && prompt.trim()) {
      body.prompt = [{ text: prompt.slice(0, 8000) }];
    }
    const cleanProject = typeof projectId === 'string' ? cleanText(projectId, 80) : '';
    if (cleanProject && cleanProject !== 'outside-of-project') {
      body.projectId = cleanProject;
    }
    let res;
    try {
      res = await this._callRpc('CreateConversation', body);
    } catch {
      throw new Error('Failed to create conversation');
    }
    const conv = normalizeConversation(res?.conversation);
    if (!conv) throw new Error('Failed to create conversation');
    this.invalidateCache();
    return conv;
  }

  async sendMessage({ conversationId, message, title = '', projectId = '' }) {
    const id = normalizeConvId(conversationId);
    if (!id) throw new Error('Invalid conversation ID');
    const text = typeof message === 'string' ? message.trim().slice(0, 8000) : '';
    if (!text) throw new Error('Message is required');
    let resolvedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
    if (!resolvedProjectId || resolvedProjectId === 'outside-of-project') {
      resolvedProjectId = '';
      const meta = await this.getConversation(id);
      if (meta?.projectId && meta.projectId !== 'outside-of-project') {
        resolvedProjectId = meta.projectId;
      }
    }
    const args = ['send-message'];
    const cleanTitle = cleanText(title, 80);
    if (cleanTitle) args.push(`--title=${cleanTitle}`);
    args.push('--', id, text);
    if (this._customExec) {
      await this._customExec(args, { projectId: resolvedProjectId });
      this.invalidateCache();
      return { ok: true, conversationId: id };
    }
    const ep = assertLoopbackEndpoint(this.endpoint());
    if (!ep) throw new Error('Antigravity conversation API unavailable');
    const exe = typeof this.env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? this.env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
    const file = exe || 'agentapi';
    const execArgs = exe ? ['agentapi', ...args] : args;
    const hostFormatted = ep.host === '::1' ? '[::1]' : ep.host;
    const childEnv = {
      ...this.env,
      ANTIGRAVITY_LS_ADDRESS: `${hostFormatted}:${ep.port}`,
      ANTIGRAVITY_CSRF_TOKEN: ep.csrf,
    };
    if (resolvedProjectId && resolvedProjectId !== 'outside-of-project') {
      childEnv.ANTIGRAVITY_PROJECT_ID = resolvedProjectId;
    } else {
      delete childEnv.ANTIGRAVITY_PROJECT_ID;
    }
    try {
      await execFileAsync(file, execArgs, {
        encoding: 'utf8',
        env: childEnv,
        timeout: 20000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
      });
    } catch {
      throw new Error('Failed to send message to conversation');
    }
    this.invalidateCache();
    return { ok: true, conversationId: id };
  }

  async dispatchTodo({ todoStore, input }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid board request');
    const todoId = typeof input.todoId === 'string' ? input.todoId.trim() : '';
    if (!todoId) throw new Error('Todo ID is required');
    const snap = await todoStore.get();
    const item = snap.items.find(entry => entry.id === todoId);
    if (!item) throw new Error('Todo item not found');
    if ((Object.hasOwn(input, 'expectedAssignee') && input.expectedAssignee !== item.assigneeConversationId) ||
        (Object.hasOwn(input, 'expectedUpdatedAt') && input.expectedUpdatedAt !== item.updatedAt) ||
        (Object.hasOwn(input, 'expectedStatus') && input.expectedStatus !== item.status)) throw new Error('Todo changed');
    if (item.done && snap.activeCount >= MAX_ACTIVE_ITEMS) throw new Error('Todo list is full');

    const rawTarget = typeof input.targetConversationId === 'string' ? input.targetConversationId.trim() : '';
    const newTitle = cleanText(input.newTitle || '', 80);
    if (!rawTarget && !newTitle) throw new Error('Target conversation or new title is required');
    if (rawTarget && newTitle) throw new Error('Specify only one of target conversation or new title');
    const language = input.language === 'en' ? 'en' : 'zh-CN';
    const instruction = cleanText(input.instruction || '', 1000);
    const brief = buildDispatchBrief({ item, instruction, coordinator: snap.coordinator, language, today: snap.today });

    let targetId = null;
    let targetTitle = '';
    if (newTitle) {
      const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : 'flash';
      if (!SAFE_MODEL_RE.test(model)) throw new Error('Invalid model name');
      let resolvedProjectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      if (!resolvedProjectId || resolvedProjectId === 'outside-of-project') {
        resolvedProjectId = '';
        const inheritFrom = normalizeConvId(snap.coordinator?.conversationId) || normalizeConvId(input.fromConversationId);
        if (inheritFrom) {
          const parentMeta = await this.getConversation(inheritFrom);
          if (parentMeta?.projectId && parentMeta.projectId !== 'outside-of-project') {
            resolvedProjectId = parentMeta.projectId;
          }
          // Re-verify task did not mutate while awaiting parent projectId lookup.
          const hasExpectations = Object.hasOwn(input, 'expectedAssignee') || Object.hasOwn(input, 'expectedUpdatedAt') || Object.hasOwn(input, 'expectedStatus');
          if (hasExpectations) {
            const latest = await todoStore.get();
            const live = latest.items.find(entry => entry.id === todoId);
            if (!live || live.updatedAt !== item.updatedAt || live.status !== item.status ||
                live.assigneeConversationId !== item.assigneeConversationId || live.dispatchCount !== item.dispatchCount) {
              throw new Error('Todo changed');
            }
          }
        }
      }
      const created = await this.createConversation({
        title: newTitle,
        prompt: brief,
        model,
        projectId: resolvedProjectId,
      });
      targetId = created.id;
      targetTitle = created.title || newTitle;
    } else {
      targetId = normalizeConvId(rawTarget);
      if (!targetId) throw new Error('Invalid conversation ID');
      const meta = await this.getConversation(targetId);
      const latest = await todoStore.get();
      const live = latest.items.find(entry => entry.id === todoId);
      if (!live || live.updatedAt !== item.updatedAt || live.status !== item.status ||
          live.assigneeConversationId !== item.assigneeConversationId || live.dispatchCount !== item.dispatchCount) {
        throw new Error('Todo changed');
      }
      if (live.done && latest.activeCount >= MAX_ACTIVE_ITEMS) throw new Error('Todo list is full');
      targetTitle = cleanText(input.targetTitle || '', 80) || meta?.title || '';
      await this.sendMessage({
        conversationId: targetId,
        message: brief,
        title: `[黑板任务] ${item.title}`,
        projectId: meta?.projectId || '',
      });
    }

    const todos = await todoStore.apply({
      action: 'recordDispatch',
      beforeDispatch: item,
      id: item.id,
      assigneeConversationId: targetId,
      assigneeTitle: targetTitle,
      message: instruction || undefined,
      fromConversationId: normalizeConvId(input.fromConversationId) || snap.coordinator?.conversationId || null,
    });
    const convRes = await this.listConversations({ force: true });
    return {
      ok: true,
      todoId: item.id,
      conversationId: targetId,
      conversationTitle: targetTitle,
      todos,
      conversations: convRes.conversations,
      conversationsAvailable: convRes.available,
    };
  }

  async reportTodo({ todoStore, input }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid board request');
    const todos = await todoStore.apply({
      action: 'report',
      id: input.todoId || input.id,
      status: input.status,
      message: input.message,
      conversationId: input.conversationId,
      author: input.author,
    });
    let notified = false;
    const coordId = normalizeConvId(todos.coordinator?.conversationId);
    const fromId = normalizeConvId(input.conversationId);
    if (input.notifyCoordinator === true && coordId && coordId !== fromId) {
      const item = todos.items.find(entry => entry.id === String(input.todoId || input.id || '').trim());
      if (item) {
        const stLabel = STATUS_LABELS_ZH[item.status] || item.status;
        const notice = `[黑板回报][${item.id}] ${item.title}\n状态：${stLabel}\n汇报：${cleanText(input.message, 300)}`;
        try {
          await this.sendMessage({ conversationId: coordId, message: notice, title: `[黑板回报] ${item.title}` });
          notified = true;
        } catch {
          notified = false;
        }
      }
    }
    return { ok: true, notified, todos };
  }

  async sendDigestToCoordinator({ todoStore, input = {} }) {
    const todos = await todoStore.get();
    const coordId = normalizeConvId(todos.coordinator?.conversationId);
    if (!coordId) throw new Error('Coordinator conversation is not set');
    const convRes = await this.listConversations({ force: true });
    const digest = buildCoordinatorDigest({
      todos,
      conversations: convRes.conversations,
      language: input.language === 'en' ? 'en' : 'zh-CN',
    });
    await this.sendMessage({
      conversationId: coordId,
      message: digest,
      title: '[共享黑板摘要]',
    });
    return { ok: true, conversationId: coordId };
  }

  async acceptTodo({ todoStore, input }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid board request');
    const todoId = typeof input.todoId === 'string' ? input.todoId.trim() : (typeof input.id === 'string' ? input.id.trim() : '');
    if (!todoId) throw new Error('Todo ID is required');
    const before = await todoStore.get();
    const item = before.items.find(entry => entry.id === todoId);
    if (!item) throw new Error('Todo item not found');
    const coordId = normalizeConvId(before.coordinator?.conversationId);
    const assigneeId = normalizeConvId(item.assigneeConversationId);

    const todos = await todoStore.apply({
      action: 'accept',
      id: todoId,
      message: input.message,
      conversationId: input.conversationId,
      author: input.author,
    });

    let archived = false;
    if (input.archive !== false && assigneeId && assigneeId !== coordId) {
      try {
        await this.archiveConversation(assigneeId);
        archived = true;
      } catch {
        archived = false;
      }
    }
    const convRes = await this.listConversations({ force: true });
    return {
      ok: true,
      todoId,
      archived,
      todos,
      conversations: convRes.conversations,
      conversationsAvailable: convRes.available,
    };
  }

  async dispatchAutonomousBatch({ todoStore, input = {} }) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid board request');
    const snap = await todoStore.get();
    const idFilter = Array.isArray(input.ids)
      ? new Set(input.ids.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean))
      : null;
    const candidates = snap.items.filter(item => {
      if (item.done || (item.status || 'todo') !== 'todo' || item.assigneeConversationId) return false;
      if (idFilter && !idFilter.has(item.id)) return false;
      return item.tier === 'auto' || (item.tier === 'verify' && Boolean(item.verifyCmd));
    });
    if (!candidates.length) throw new Error('No autonomous tasks ready to dispatch');

    const limit = Math.max(1, Math.min(5, Number(input.limit) || 3));
    const batch = candidates.slice(0, limit);
    const model = typeof input.model === 'string' && SAFE_MODEL_RE.test(input.model.trim()) ? input.model.trim() : 'flash';
    const language = input.language === 'en' ? 'en' : 'zh-CN';
    const prefix = language === 'en' ? '[Auto]' : '【子对话】';
    const dispatched = [];

    for (const candidate of batch) {
      try {
        const res = await this.dispatchTodo({
          todoStore,
          input: {
            todoId: candidate.id,
            newTitle: `${prefix} ${candidate.title}`.slice(0, 80),
            model,
            language,
            fromConversationId: input.fromConversationId || snap.coordinator?.conversationId || null,
          },
        });
        dispatched.push({ todoId: candidate.id, conversationId: res.conversationId, conversationTitle: res.conversationTitle });
      } catch (err) {
        if (!dispatched.length) throw err;
        break;
      }
    }

    const [todos, convRes] = await Promise.all([
      todoStore.get(),
      this.listConversations({ force: true }),
    ]);
    return {
      ok: true,
      dispatchedCount: dispatched.length,
      remainingReadyCount: Math.max(0, candidates.length - dispatched.length),
      dispatched,
      todos,
      conversations: convRes.conversations,
      conversationsAvailable: convRes.available,
    };
  }
}

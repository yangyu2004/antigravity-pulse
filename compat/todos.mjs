// Global persisted shared blackboard & todo store across Antigravity windows, side pane, and AI CLI.
import { readFile, mkdir, open, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { platformPaths } from './platform.mjs';

const SCHEMA_VERSION = 1;
const MAX_ITEMS = 300;
export const MAX_ACTIVE_ITEMS = 200;
export const MAX_TRASH_ITEMS = 100;
const MAX_TITLE_LEN = 140;
const MAX_GROUP_LEN = 24;
const MAX_NOTE_LEN = 240;
const MAX_ASSIGNEE_TITLE_LEN = 80;
const MAX_REPORT_MSG_LEN = 300;
const MAX_AUTHOR_LEN = 48;
const MAX_VERIFY_CMD_LEN = 500;
const MAX_VERIFY_SUMMARY_LEN = 240;
const DEFAULT_MAX_RETRIES = 3;
const MIN_MAX_RETRIES = 1;
const MAX_MAX_RETRIES = 10;
const MAX_REPORTS_PER_ITEM = 15;
const MAX_EVENTS = 80;
const MAX_SYNC_BATCH = 50;
const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 15000;
const REAP_STALE_MS = 10000;
const WIN_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SENSITIVE_TEXT_RE = /(?<![A-Za-z0-9_])((?:Bearer|Basic)\s+[^\s'",;]+|sk-(?:cpa-|vm-|proj-|ant-|or-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|x-antigravity-csrf-token['"]?\s*[:=]\s*(?:'[^']+'|"[^"]+"|[^\s'",;}\]]+)|(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)['"]?\s*[=:]\s*(?:'[^']+'|"[^"]+"|(?:(?:Bearer|Basic|Token)\s+)?[^\s'";&,}\]]+))/gi;
const SAFE_ERROR_MESSAGES = new Set([
  'Invalid todo request',
  'Unsupported todo action',
  'Todo title is required',
  'Todo list is full',
  'Todo ID is required',
  'Todo item not found',
  'Trash item not found',
  'Invalid todo priority update',
  'Invalid priority',
  'Invalid todo status',
  'Invalid todo tier',
  'Invalid max retries',
  'Verification command is required for verify-tier task',
  'Invalid due date',
  'Invalid conversation ID',
  'Report message is required',
  'Invalid sync batch',
  'Todos could not be read',
  'Todos file is corrupted',
  'Invalid todos schema',
  'Todos could not be saved',
  'Todo lock timed out',
  'Sidecar ownership changed',
]);

export function safeTodoErrorMessage(err) {
  const msg = typeof err?.message === 'string' ? err.message : '';
  return SAFE_ERROR_MESSAGES.has(msg) ? msg : 'Todos could not be updated';
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_PRIORITIES = new Set(['high', 'normal', 'low']);
const VALID_SOURCES = new Set(['manual', 'ai']);
export const VALID_TODO_STATUSES = new Set(['todo', 'in_progress', 'review', 'blocked', 'done']);
export const VALID_TODO_TIERS = new Set(['auto', 'verify', 'human']);
const VALID_EVENT_TYPES = new Set(['dispatch', 'report', 'assign', 'status', 'coordinator', 'note', 'verify', 'accept', 'delete', 'restore', 'purge']);
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

export const VALID_TODO_ACTIONS = new Set([
  'list',
  'add',
  'toggle',
  'update',
  'delete',
  'restore',
  'purge',
  'emptyTrash',
  'clearCompleted',
  'setPriority',
  'setStatus',
  'setDueDate',
  'rescheduleOverdue',
  'assign',
  'recordDispatch',
  'recordVerify',
  'report',
  'accept',
  'setCoordinator',
  'sync',
]);

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function cleanText(raw, maxLen) {
  if (typeof raw !== 'string') return '';
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(collapsed).slice(0, maxLen).join('');
}

export function normalizeTodoTitle(raw) {
  return cleanText(raw, MAX_TITLE_LEN).toLowerCase();
}

function normalizePriority(raw, fallback = 'normal') {
  return typeof raw === 'string' && VALID_PRIORITIES.has(raw) ? raw : fallback;
}

function normalizeSource(raw, fallback = 'manual') {
  return typeof raw === 'string' && VALID_SOURCES.has(raw) ? raw : fallback;
}

function normalizeStatus(raw, fallback = 'todo') {
  return typeof raw === 'string' && VALID_TODO_STATUSES.has(raw) ? raw : fallback;
}

export function normalizeTier(raw, { strict = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === 'none' || trimmed === 'clear') return null;
    if (VALID_TODO_TIERS.has(trimmed)) return trimmed;
  }
  if (strict) throw new Error('Invalid todo tier');
  return null;
}

function normalizeMaxRetries(raw, { fallback = DEFAULT_MAX_RETRIES, strict = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const n = typeof raw === 'number' ? raw : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  if (Number.isInteger(n) && n >= MIN_MAX_RETRIES && n <= MAX_MAX_RETRIES) return n;
  if (strict) throw new Error('Invalid max retries');
  return fallback;
}

export function redactSensitiveText(raw, maxLen = MAX_VERIFY_SUMMARY_LEN) {
  if (typeof raw !== 'string') return '';
  return cleanText(raw.replace(SENSITIVE_TEXT_RE, '[REDACTED]'), maxLen);
}

function sanitizeLastVerify(raw, fallbackIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const ok = Boolean(raw.ok);
  const exitCode = Number.isSafeInteger(raw.exitCode) ? raw.exitCode : (ok ? 0 : 1);
  return {
    ok,
    exitCode,
    summary: redactSensitiveText(typeof raw.summary === 'string' ? raw.summary : '', MAX_VERIFY_SUMMARY_LEN),
    at: normalizeIso(raw.at, fallbackIso),
  };
}

function normalizeConversationId(raw) {
  return typeof raw === 'string' && GUID_RE.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

export function localDateString(nowMs = Date.now()) {
  const dt = new Date(nowMs);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function normalizeDueDate(raw, nowMs = Date.now()) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'none' || trimmed === 'clear') return null;
  if (trimmed === 'today') return localDateString(nowMs);
  if (trimmed === 'tomorrow') {
    const dt = new Date(nowMs);
    dt.setDate(dt.getDate() + 1);
    return localDateString(dt.getTime());
  }
  const rel = trimmed.match(/^\+(\d{1,3})d$/);
  if (rel) {
    const dt = new Date(nowMs);
    dt.setDate(dt.getDate() + Number(rel[1]));
    return localDateString(dt.getTime());
  }
  const m = trimmed.match(DATE_RE);
  if (!m) return undefined;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return undefined;
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export function diffCalendarDays(fromDate, toDate) {
  const a = typeof fromDate === 'string' ? fromDate.match(DATE_RE) : null;
  const b = typeof toDate === 'string' ? toDate.match(DATE_RE) : null;
  if (!a || !b) return null;
  const ay = Number(a[1]), am = Number(a[2]), ad = Number(a[3]);
  const by = Number(b[1]), bm = Number(b[2]), bd = Number(b[3]);
  const dtA = new Date(Date.UTC(ay, am - 1, ad));
  const dtB = new Date(Date.UTC(by, bm - 1, bd));
  if (dtA.getUTCFullYear() !== ay || dtA.getUTCMonth() !== am - 1 || dtA.getUTCDate() !== ad) return null;
  if (dtB.getUTCFullYear() !== by || dtB.getUTCMonth() !== bm - 1 || dtB.getUTCDate() !== bd) return null;
  return Math.round((dtB.getTime() - dtA.getTime()) / 86400000);
}

function normalizeIso(raw, fallback) {
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) return raw;
  return fallback;
}

function sanitizeCoordinator(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { conversationId: null, title: '', updatedAt: null };
  }
  const conversationId = normalizeConversationId(raw.conversationId);
  if (!conversationId) return { conversationId: null, title: '', updatedAt: null };
  return {
    conversationId,
    title: cleanText(raw.title, MAX_ASSIGNEE_TITLE_LEN),
    updatedAt: normalizeIso(raw.updatedAt, null),
  };
}

function sanitizeReport(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const message = cleanText(raw.message, MAX_REPORT_MSG_LEN);
  if (!message) return null;
  const id = typeof raw.id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(raw.id.trim())
    ? raw.id.trim()
    : randomUUID().slice(0, 8);
  const status = typeof raw.status === 'string' && VALID_TODO_STATUSES.has(raw.status) ? raw.status : null;
  return {
    id,
    at: normalizeIso(raw.at, nowIso),
    status,
    conversationId: normalizeConversationId(raw.conversationId),
    author: cleanText(raw.author, MAX_AUTHOR_LEN),
    message,
  };
}

function sanitizeEvent(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const type = typeof raw.type === 'string' && VALID_EVENT_TYPES.has(raw.type) ? raw.type : 'note';
  const id = typeof raw.id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(raw.id.trim())
    ? raw.id.trim()
    : randomUUID().slice(0, 8);
  const status = typeof raw.status === 'string' && VALID_TODO_STATUSES.has(raw.status) ? raw.status : null;
  return {
    id,
    type,
    todoId: typeof raw.todoId === 'string' && /^[a-z0-9_-]{4,64}$/i.test(raw.todoId.trim()) ? raw.todoId.trim() : null,
    todoTitle: cleanText(raw.todoTitle, MAX_TITLE_LEN),
    fromConversationId: normalizeConversationId(raw.fromConversationId),
    toConversationId: normalizeConversationId(raw.toConversationId),
    toTitle: cleanText(raw.toTitle, MAX_ASSIGNEE_TITLE_LEN),
    status,
    message: cleanText(raw.message, MAX_REPORT_MSG_LEN),
    at: normalizeIso(raw.at, nowIso),
  };
}

function sanitizeStoredItem(raw, nowIso, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = cleanText(raw.title, MAX_TITLE_LEN);
  if (!title) return null;
  const id = typeof raw.id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(raw.id.trim())
    ? raw.id.trim()
    : randomUUID().slice(0, 8);
  const rawStatus = typeof raw.status === 'string' && VALID_TODO_STATUSES.has(raw.status) ? raw.status : null;
  const done = rawStatus ? rawStatus === 'done' : raw.done === true;
  const status = done ? 'done' : (rawStatus || 'todo');
  const createdAt = normalizeIso(raw.createdAt, nowIso);
  const updatedAt = normalizeIso(raw.updatedAt, createdAt);
  const completedAt = done ? normalizeIso(raw.completedAt, updatedAt) : null;
  const assigneeConversationId = normalizeConversationId(raw.assigneeConversationId);
  const assigneeTitle = assigneeConversationId ? cleanText(raw.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN) : '';
  const parsedDue = normalizeDueDate(raw.dueDate, nowMs);
  const dueDate = parsedDue === undefined ? null : parsedDue;
  const dispatchedAt = normalizeIso(raw.dispatchedAt, null);
  const dispatchCount = Number.isSafeInteger(raw.dispatchCount) && raw.dispatchCount >= 0 ? raw.dispatchCount : 0;
  const tier = normalizeTier(raw.tier);
  const verifyCmd = cleanText(raw.verifyCmd, MAX_VERIFY_CMD_LEN);
  const maxRetries = normalizeMaxRetries(raw.maxRetries);
  const retryCount = Number.isSafeInteger(raw.retryCount) && raw.retryCount >= 0 ? Math.min(100, raw.retryCount) : 0;
  const lastVerify = sanitizeLastVerify(raw.lastVerify, updatedAt);
  const reports = [];
  if (Array.isArray(raw.reports)) {
    for (const entry of raw.reports) {
      const clean = sanitizeReport(entry, updatedAt);
      if (clean) reports.push(clean);
      if (reports.length >= MAX_REPORTS_PER_ITEM) break;
    }
  }
  return {
    id,
    title,
    done,
    status,
    priority: normalizePriority(raw.priority),
    tier,
    verifyCmd,
    maxRetries,
    retryCount,
    lastVerify,
    group: cleanText(raw.group, MAX_GROUP_LEN),
    note: cleanText(raw.note, MAX_NOTE_LEN),
    dueDate,
    source: normalizeSource(raw.source),
    conversationId: normalizeConversationId(raw.conversationId),
    assigneeConversationId,
    assigneeTitle,
    dispatchedAt,
    dispatchCount,
    reports,
    createdAt,
    updatedAt,
    completedAt,
  };
}

function sanitizeTrashItem(raw, nowIso, nowMs = Date.now()) {
  const base = sanitizeStoredItem(raw, nowIso, nowMs);
  if (!base) return null;
  return {
    ...base,
    deletedAt: normalizeIso(raw?.deletedAt, nowIso),
  };
}

function sortTrashItems(trash) {
  return [...trash].sort((a, b) => {
    const ta = Date.parse(a.deletedAt || a.updatedAt) || 0;
    const tb = Date.parse(b.deletedAt || b.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return String(a.id).localeCompare(String(b.id));
  });
}

function sortItems(items) {
  return [...items].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (!a.done) {
      const pa = PRIORITY_RANK[a.priority] ?? 1;
      const pb = PRIORITY_RANK[b.priority] ?? 1;
      if (pa !== pb) return pa - pb;
    }
    const ta = Date.parse(a.done ? (a.completedAt || a.updatedAt) : a.updatedAt) || 0;
    const tb = Date.parse(b.done ? (b.completedAt || b.updatedAt) : b.updatedAt) || 0;
    if (tb !== ta) return tb - ta;
    return String(a.id).localeCompare(String(b.id));
  });
}

function pushEvent(doc, nowIso, event) {
  if (!Array.isArray(doc.events)) doc.events = [];
  const clean = sanitizeEvent({ id: randomUUID().slice(0, 8), at: nowIso, ...event }, nowIso);
  if (!clean) return;
  doc.events.unshift(clean);
  if (doc.events.length > MAX_EVENTS) doc.events.length = MAX_EVENTS;
}

function activeCount(doc) {
  return doc.items.reduce((count, item) => count + Number(!item.done), 0);
}

function ensureCapacityForNewItem(doc, isNewActive = true) {
  if (isNewActive && activeCount(doc) >= MAX_ACTIVE_ITEMS) throw new Error('Todo list is full');
  while (doc.items.length >= MAX_ITEMS) {
    let oldestIdx = -1;
    let oldestTs = Infinity;
    for (let i = 0; i < doc.items.length; i++) {
      const entry = doc.items[i];
      if (!entry.done) continue;
      const ts = Date.parse(entry.completedAt || entry.updatedAt || entry.createdAt) || 0;
      if (ts <= oldestTs) {
        oldestTs = ts;
        oldestIdx = i;
      }
    }
    if (oldestIdx < 0) throw new Error('Todo list is full');
    doc.items.splice(oldestIdx, 1);
  }
}

function buildView(doc, nowMs = Date.now()) {
  const today = localDateString(nowMs);
  const items = sortItems(doc.items || []);
  const trash = sortTrashItems(doc.trash || []).slice(0, MAX_TRASH_ITEMS);
  let activeCount = 0;
  let doneCount = 0;
  let aiCount = 0;
  let assignedCount = 0;
  let overdueCount = 0;
  let todayActiveCount = 0;
  let todayDoneCount = 0;
  let unscheduledCount = 0;
  let autoReadyCount = 0;
  const statusCounts = { todo: 0, in_progress: 0, review: 0, blocked: 0, done: 0 };
  const activeGroupCounts = new Map();
  const doneGroupCounts = new Map();
  for (const item of items) {
    const st = item.done ? 'done' : normalizeStatus(item.status, 'todo');
    statusCounts[st] = (statusCounts[st] || 0) + 1;
    if (item.done) {
      doneCount++;
      if (item.dueDate === today) todayDoneCount++;
      if (item.group) doneGroupCounts.set(item.group, (doneGroupCounts.get(item.group) || 0) + 1);
    } else {
      activeCount++;
      if (item.assigneeConversationId) assignedCount++;
      else if (st === 'todo' && (item.tier === 'auto' || (item.tier === 'verify' && Boolean(item.verifyCmd)))) {
        autoReadyCount++;
      }
      if (!item.dueDate) unscheduledCount++;
      else if (item.dueDate < today) overdueCount++;
      else if (item.dueDate === today) todayActiveCount++;
      if (item.group) activeGroupCounts.set(item.group, (activeGroupCounts.get(item.group) || 0) + 1);
    }
    if (item.source === 'ai') aiCount++;
  }
  const groups = [...activeGroupCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([name]) => name);
  const doneGroups = [...doneGroupCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([name]) => name);
  const allGroups = [...groups, ...doneGroups.filter(name => !activeGroupCounts.has(name))];
  return {
    schema: SCHEMA_VERSION,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    today,
    coordinator: sanitizeCoordinator(doc.coordinator),
    items,
    trash,
    trashCount: trash.length,
    events: Array.isArray(doc.events) ? doc.events.slice(0, MAX_EVENTS) : [],
    activeCount,
    doneCount,
    aiCount,
    assignedCount,
    overdueCount,
    todayActiveCount,
    todayDoneCount,
    unscheduledCount,
    autoReadyCount,
    statusCounts,
    groups,
    doneGroups,
    allGroups,
  };
}

export function defaultTodosPath(options = {}) {
  const env = options.env || process.env;
  if (env?.AG_PULSE_TODOS_FILE) return env.AG_PULSE_TODOS_FILE;
  return join(dirname(platformPaths(options).settings), 'todos.json');
}

export class TodoStore {
  constructor({ file = defaultTodosPath(), now = Date.now, owns = () => true } = {}) {
    this.file = file;
    this.now = now;
    this.owns = owns;
    this.queue = Promise.resolve();
    this._cache = null;
    this._cacheStat = null;
  }

  _emptyDoc() {
    return {
      schema: SCHEMA_VERSION,
      revision: 0,
      updatedAt: null,
      coordinator: { conversationId: null, title: '', updatedAt: null },
      items: [],
      trash: [],
      events: [],
    };
  }

  async _readDiskFresh() {
    let raw;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return this._emptyDoc();
      throw new Error('Todos could not be read');
    }
    let parsed;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('Todos file is corrupted');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== SCHEMA_VERSION || !Array.isArray(parsed.items)) {
      throw new Error('Invalid todos schema');
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const seenIds = new Set();
    const items = [];
    for (const entry of parsed.items) {
      const clean = sanitizeStoredItem(entry, nowIso, nowMs);
      if (!clean) continue;
      if (seenIds.has(clean.id)) clean.id = randomUUID().slice(0, 8);
      seenIds.add(clean.id);
      items.push(clean);
      if (items.length >= MAX_ITEMS) break;
    }
    const trash = [];
    if (Array.isArray(parsed.trash)) {
      const seenTrashIds = new Set();
      for (const entry of parsed.trash) {
        const clean = sanitizeTrashItem(entry, nowIso, nowMs);
        if (!clean) continue;
        if (seenTrashIds.has(clean.id)) clean.id = randomUUID().slice(0, 8);
        seenTrashIds.add(clean.id);
        trash.push(clean);
        if (trash.length >= MAX_TRASH_ITEMS) break;
      }
    }
    const events = [];
    if (Array.isArray(parsed.events)) {
      for (const ev of parsed.events) {
        const clean = sanitizeEvent(ev, nowIso);
        if (clean) events.push(clean);
        if (events.length >= MAX_EVENTS) break;
      }
    }
    return {
      schema: SCHEMA_VERSION,
      revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      coordinator: sanitizeCoordinator(parsed.coordinator),
      items,
      trash: sortTrashItems(trash),
      events,
    };
  }

  async get() {
    await this.queue;
    const nowMs = this.now();
    const today = localDateString(nowMs);
    let st = null;
    try {
      st = await stat(this.file);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const empty = buildView(this._emptyDoc(), nowMs);
        this._cache = empty;
        this._cacheStat = null;
        return empty;
      }
      throw new Error('Todos could not be read');
    }
    if (
      this._cache &&
      this._cacheStat &&
      this._cache.today === today &&
      this._cacheStat.mtimeMs === st.mtimeMs &&
      this._cacheStat.size === st.size &&
      this._cacheStat.ino === st.ino
    ) {
      return this._cache;
    }
    const doc = await this._readDiskFresh();
    const view = buildView(doc, this.now());
    this._cache = view;
    this._cacheStat = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    return view;
  }

  async snapshot() {
    try {
      return await this.get();
    } catch (err) {
      return {
        ...buildView(this._emptyDoc(), this.now()),
        error: err?.message || 'Todos could not be read',
      };
    }
  }

  async _tryReapStaleLock(lockFile) {
    const reapFile = `${lockFile}.reap`;
    const reapToken = randomUUID();
    let gotReap = false;
    try {
      const fh = await open(reapFile, 'wx', 0o600);
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token: reapToken, createdAt: Date.now() }), 'utf8');
      } finally {
        await fh.close();
      }
      gotReap = true;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const rst = await stat(reapFile);
          if (Date.now() - rst.mtimeMs > REAP_STALE_MS) await unlink(reapFile).catch(() => {});
        } catch {}
      }
      return;
    }
    try {
      const st = await stat(lockFile);
      let holder = null;
      try {
        holder = JSON.parse(await readFile(lockFile, 'utf8'));
      } catch {}
      const pid = Number(holder?.pid);
      const dead = Number.isSafeInteger(pid) && pid > 0 ? !isPidAlive(pid) : (Date.now() - st.mtimeMs > STALE_LOCK_MS);
      if (dead || Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        await unlink(lockFile).catch(() => {});
      }
    } catch {
      // Lock disappeared while reaping.
    } finally {
      if (gotReap) {
        try {
          const cur = JSON.parse(await readFile(reapFile, 'utf8'));
          if (cur?.token === reapToken) await unlink(reapFile).catch(() => {});
        } catch {}
      }
    }
  }

  async _withFileLock(fn) {
    try {
      await mkdir(dirname(this.file), { recursive: true });
    } catch {
      throw new Error('Todos could not be saved');
    }
    const lockFile = `${this.file}.lock`;
    const token = randomUUID();
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const fh = await open(lockFile, 'wx', 0o600);
        try {
          await fh.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }), 'utf8');
        } finally {
          await fh.close();
        }
        break;
      } catch (err) {
        const transient = err?.code === 'EEXIST' || (process.platform === 'win32' && WIN_RETRY_CODES.has(err?.code));
        if (!transient) throw new Error('Todos could not be saved');
        if (err?.code === 'EEXIST') await this._tryReapStaleLock(lockFile);
        if (Date.now() >= deadline) throw new Error('Todo lock timed out');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        const cur = JSON.parse(await readFile(lockFile, 'utf8'));
        if (cur?.token === token) await unlink(lockFile).catch(() => {});
      } catch {}
    }
  }

  async _writeAtomic(doc) {
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(doc, null, 2) + '\n', 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(tmp, this.file);
          break;
        } catch (err) {
          if (process.platform === 'win32' && WIN_RETRY_CODES.has(err?.code) && attempt < 8) {
            await new Promise(resolve => setTimeout(resolve, 25));
            continue;
          }
          throw err;
        }
      }
    } catch {
      throw new Error('Todos could not be saved');
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
    try {
      const st = await stat(this.file);
      this._cacheStat = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    } catch {
      this._cacheStat = null;
    }
  }

  async _mutate(mutator) {
    if (this.owns && !await this.owns()) throw new Error('Sidecar ownership changed');
    const operation = this.queue.then(() => this._withFileLock(async () => {
      if (this.owns && !await this.owns()) throw new Error('Sidecar ownership changed');
      const doc = await this._readDiskFresh();
      const nowMs = this.now();
      const nowIso = new Date(nowMs).toISOString();
      const previousActive = activeCount(doc);
      const changed = mutator(doc, nowIso, nowMs);
      // Reopening an archive does not need a new slot. Never evict a sibling here.
      if (changed && activeCount(doc) > Math.max(MAX_ACTIVE_ITEMS, previousActive)) {
        throw new Error('Todo list is full');
      }
      if (changed) {
        doc.revision = Math.max(nowMs, (doc.revision || 0) + 1);
        doc.updatedAt = nowIso;
        doc.items = sortItems(doc.items);
        doc.trash = sortTrashItems(Array.isArray(doc.trash) ? doc.trash : []).slice(0, MAX_TRASH_ITEMS);
        await this._writeAtomic(doc);
      }
      const view = buildView(doc, nowMs);
      this._cache = view;
      return view;
    }));
    this.queue = operation.catch(() => {});
    return operation;
  }

  async apply(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Invalid todo request');
    }
    const action = input.action;
    if (typeof action !== 'string' || !VALID_TODO_ACTIONS.has(action)) {
      throw new Error('Unsupported todo action');
    }
    if (action === 'list') return this.get();

    if (action === 'setCoordinator') {
      const rawId = input.conversationId;
      const clearing = rawId === null || rawId === '' || rawId === undefined;
      const convId = clearing ? null : normalizeConversationId(rawId);
      if (!clearing && !convId) throw new Error('Invalid conversation ID');
      const title = convId ? cleanText(input.title, MAX_ASSIGNEE_TITLE_LEN) : '';
      return this._mutate((doc, nowIso) => {
        const cur = sanitizeCoordinator(doc.coordinator);
        if (cur.conversationId === convId && cur.title === title) return false;
        doc.coordinator = { conversationId: convId, title, updatedAt: convId ? nowIso : null };
        pushEvent(doc, nowIso, {
          type: 'coordinator',
          toConversationId: convId,
          toTitle: title,
          message: convId ? `Set coordinator: ${title || convId.slice(0, 8)}` : 'Cleared coordinator',
        });
        return true;
      });
    }

    if (action === 'add') {
      const title = cleanText(input.title, MAX_TITLE_LEN);
      if (!title) throw new Error('Todo title is required');
      const priority = normalizePriority(input.priority);
      const tier = Object.hasOwn(input, 'tier') ? normalizeTier(input.tier, { strict: true }) : null;
      const verifyCmd = cleanText(input.verifyCmd, MAX_VERIFY_CMD_LEN);
      const maxRetries = Object.hasOwn(input, 'maxRetries') ? normalizeMaxRetries(input.maxRetries, { strict: true }) : DEFAULT_MAX_RETRIES;
      const group = cleanText(input.group, MAX_GROUP_LEN);
      const note = cleanText(input.note, MAX_NOTE_LEN);
      const hasDueDate = Object.hasOwn(input, 'dueDate');
      if (hasDueDate && normalizeDueDate(input.dueDate, this.now()) === undefined) throw new Error('Invalid due date');
      const source = normalizeSource(input.source);
      const conversationId = normalizeConversationId(input.conversationId);
      const rawAssignee = input.assigneeConversationId;
      const hasAssignee = rawAssignee !== null && rawAssignee !== undefined && rawAssignee !== '';
      const assigneeConversationId = hasAssignee ? normalizeConversationId(rawAssignee) : null;
      if (hasAssignee && !assigneeConversationId) throw new Error('Invalid conversation ID');
      const assigneeTitle = assigneeConversationId ? cleanText(input.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN) : '';
      const status = Object.hasOwn(input, 'status')
        ? (VALID_TODO_STATUSES.has(input.status) ? input.status : (() => { throw new Error('Invalid todo status'); })())
        : 'todo';
      const done = status === 'done';
      if (done && tier === 'verify' && !verifyCmd) {
        throw new Error('Verification command is required for verify-tier task');
      }
      return this._mutate((doc, nowIso, nowMs) => {
        ensureCapacityForNewItem(doc, !done);
        const dueDate = hasDueDate ? normalizeDueDate(input.dueDate, nowMs) : null;
        if (dueDate === undefined) throw new Error('Invalid due date');
        const id = randomUUID().slice(0, 8);
        doc.items.unshift({
          id,
          title,
          done,
          status,
          priority,
          tier,
          verifyCmd,
          maxRetries,
          retryCount: 0,
          lastVerify: null,
          group,
          note,
          dueDate,
          source,
          conversationId,
          assigneeConversationId,
          assigneeTitle,
          dispatchedAt: null,
          dispatchCount: 0,
          reports: [],
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: done ? nowIso : null,
        });
        if (assigneeConversationId) {
          pushEvent(doc, nowIso, {
            type: 'assign',
            todoId: id,
            todoTitle: title,
            fromConversationId: conversationId,
            toConversationId: assigneeConversationId,
            toTitle: assigneeTitle,
            status,
            message: `Assigned to ${assigneeTitle || assigneeConversationId.slice(0, 8)}`,
          });
        }
        return true;
      });
    }

    if (action === 'toggle') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        const nextDone = typeof input.done === 'boolean' ? input.done : !item.done;
        if (item.done === nextDone) return false;
        if (nextDone && item.tier === 'verify' && !item.verifyCmd) {
          throw new Error('Verification command is required for verify-tier task');
        }
        item.done = nextDone;
        item.status = nextDone ? 'done' : (item.dispatchedAt ? 'in_progress' : 'todo');
        item.updatedAt = nowIso;
        item.completedAt = nextDone ? nowIso : null;
        return true;
      });
    }

    if (action === 'setStatus') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      if (typeof input.status !== 'string' || !VALID_TODO_STATUSES.has(input.status)) {
        throw new Error('Invalid todo status');
      }
      const nextStatus = input.status;
      const message = cleanText(input.message, MAX_REPORT_MSG_LEN);
      const fromConv = normalizeConversationId(input.conversationId);
      const author = cleanText(input.author, MAX_AUTHOR_LEN);
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        const nextDone = nextStatus === 'done';
        if (item.status === nextStatus && item.done === nextDone && !message) return false;
        if (nextDone && item.tier === 'verify' && !item.verifyCmd) {
          throw new Error('Verification command is required for verify-tier task');
        }
        item.status = nextStatus;
        item.done = nextDone;
        item.completedAt = nextDone ? (item.completedAt || nowIso) : null;
        item.updatedAt = nowIso;
        if (message) {
          if (!Array.isArray(item.reports)) item.reports = [];
          item.reports.unshift({
            id: randomUUID().slice(0, 8),
            at: nowIso,
            status: nextStatus,
            conversationId: fromConv,
            author,
            message,
          });
          if (item.reports.length > MAX_REPORTS_PER_ITEM) item.reports.length = MAX_REPORTS_PER_ITEM;
        }
        pushEvent(doc, nowIso, {
          type: message ? 'report' : 'status',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv,
          toConversationId: item.assigneeConversationId,
          toTitle: item.assigneeTitle,
          status: nextStatus,
          message: message || `Status -> ${nextStatus}`,
        });
        return true;
      });
    }

    if (action === 'assign') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const rawAssignee = input.assigneeConversationId;
      const clearing = rawAssignee === null || rawAssignee === '' || rawAssignee === undefined;
      const assigneeId = clearing ? null : normalizeConversationId(rawAssignee);
      if (!clearing && !assigneeId) throw new Error('Invalid conversation ID');
      const assigneeTitle = assigneeId ? cleanText(input.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN) : '';
      const fromConv = normalizeConversationId(input.fromConversationId);
      const nextStatus = Object.hasOwn(input, 'status')
        ? (VALID_TODO_STATUSES.has(input.status) ? input.status : (() => { throw new Error('Invalid todo status'); })())
        : null;
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        let changed = false;
        if (item.assigneeConversationId !== assigneeId || item.assigneeTitle !== assigneeTitle) {
          item.assigneeConversationId = assigneeId;
          item.assigneeTitle = assigneeTitle;
          changed = true;
        }
        if (nextStatus && item.status !== nextStatus) {
          if (nextStatus === 'done' && item.tier === 'verify' && !item.verifyCmd) {
            throw new Error('Verification command is required for verify-tier task');
          }
          item.status = nextStatus;
          item.done = nextStatus === 'done';
          item.completedAt = item.done ? (item.completedAt || nowIso) : null;
          changed = true;
        }
        if (!changed) return false;
        item.updatedAt = nowIso;
        pushEvent(doc, nowIso, {
          type: 'assign',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv,
          toConversationId: assigneeId,
          toTitle: assigneeTitle,
          status: item.status,
          message: assigneeId ? `Assigned to ${assigneeTitle || assigneeId.slice(0, 8)}` : 'Unassigned',
        });
        return true;
      });
    }

    if (action === 'recordDispatch') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const assigneeId = normalizeConversationId(input.assigneeConversationId);
      if (!assigneeId) throw new Error('Invalid conversation ID');
      const assigneeTitle = cleanText(input.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN);
      const fromConv = normalizeConversationId(input.fromConversationId);
      const message = cleanText(input.message, MAX_REPORT_MSG_LEN);
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        // A worker can report or be reassigned while the message is in flight.
        const before = input.beforeDispatch;
        const unchanged = !before || (item.updatedAt === before.updatedAt && item.status === before.status &&
          item.assigneeConversationId === before.assigneeConversationId && item.dispatchCount === before.dispatchCount &&
          item.reports[0]?.id === before.reports?.[0]?.id);
        if (unchanged && (!item.done || activeCount(doc) < MAX_ACTIVE_ITEMS)) {
          if (assigneeTitle || item.assigneeConversationId !== assigneeId) item.assigneeTitle = assigneeTitle;
          item.assigneeConversationId = assigneeId;
          item.status = 'in_progress';
          item.done = false;
          item.completedAt = null;
          item.retryCount = 0;
        }
        item.dispatchedAt = nowIso;
        item.dispatchCount = (Number.isSafeInteger(item.dispatchCount) ? item.dispatchCount : 0) + 1;
        item.updatedAt = nowIso;
        pushEvent(doc, nowIso, {
          type: 'dispatch',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv || doc.coordinator?.conversationId || null,
          toConversationId: assigneeId,
          toTitle: assigneeTitle,
          status: item.status,
          message: message || `Dispatched to ${assigneeTitle || assigneeId.slice(0, 8)}`,
        });
        return true;
      });
    }

    if (action === 'recordVerify') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const fromConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        const verifyPayload = input.lastVerify && typeof input.lastVerify === 'object' ? input.lastVerify : input;
        const cleanVerify = sanitizeLastVerify({ ...verifyPayload, at: nowIso }, nowIso);
        if (!cleanVerify) throw new Error('Invalid todo request');
        item.lastVerify = cleanVerify;
        if (cleanVerify.ok) {
          item.retryCount = 0;
        } else if (Number.isSafeInteger(input.retryCount) && input.retryCount >= 0) {
          item.retryCount = Math.min(100, input.retryCount);
        }
        item.updatedAt = nowIso;
        pushEvent(doc, nowIso, {
          type: 'verify',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv,
          toConversationId: item.assigneeConversationId,
          toTitle: item.assigneeTitle,
          status: item.status,
          message: `${cleanVerify.ok ? 'Verify PASS' : `Verify FAIL (exit ${cleanVerify.exitCode})`}${cleanVerify.summary ? `: ${cleanVerify.summary}` : ''}`,
        });
        return true;
      });
    }

    if (action === 'accept') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const message = cleanText(input.message, MAX_REPORT_MSG_LEN);
      const fromConv = normalizeConversationId(input.conversationId);
      const author = cleanText(input.author, MAX_AUTHOR_LEN);
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        if (item.done && item.status === 'done' && !message) return false;
        item.status = 'done';
        item.done = true;
        item.completedAt = item.completedAt || nowIso;
        item.retryCount = 0;
        item.updatedAt = nowIso;
        if (message) {
          if (!Array.isArray(item.reports)) item.reports = [];
          item.reports.unshift({
            id: randomUUID().slice(0, 8),
            at: nowIso,
            status: 'done',
            conversationId: fromConv,
            author,
            message,
          });
          if (item.reports.length > MAX_REPORTS_PER_ITEM) item.reports.length = MAX_REPORTS_PER_ITEM;
        }
        pushEvent(doc, nowIso, {
          type: 'accept',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv || doc.coordinator?.conversationId || null,
          toConversationId: item.assigneeConversationId,
          toTitle: item.assigneeTitle,
          status: 'done',
          message: message || 'Accepted and completed',
        });
        return true;
      });
    }

    if (action === 'report') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const message = cleanText(input.message, MAX_REPORT_MSG_LEN);
      if (!message) throw new Error('Report message is required');
      const nextStatus = Object.hasOwn(input, 'status') && input.status !== null && input.status !== undefined && input.status !== ''
        ? (VALID_TODO_STATUSES.has(input.status) ? input.status : (() => { throw new Error('Invalid todo status'); })())
        : null;
      const fromConv = normalizeConversationId(input.conversationId);
      const author = cleanText(input.author, MAX_AUTHOR_LEN);
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        if (nextStatus) {
          if (nextStatus === 'done' && item.tier === 'verify' && !item.verifyCmd) {
            throw new Error('Verification command is required for verify-tier task');
          }
          item.status = nextStatus;
          item.done = nextStatus === 'done';
          item.completedAt = item.done ? (item.completedAt || nowIso) : null;
        }
        if (!Array.isArray(item.reports)) item.reports = [];
        item.reports.unshift({
          id: randomUUID().slice(0, 8),
          at: nowIso,
          status: nextStatus || item.status,
          conversationId: fromConv,
          author,
          message,
        });
        if (item.reports.length > MAX_REPORTS_PER_ITEM) item.reports.length = MAX_REPORTS_PER_ITEM;
        item.updatedAt = nowIso;
        pushEvent(doc, nowIso, {
          type: 'report',
          todoId: item.id,
          todoTitle: item.title,
          fromConversationId: fromConv,
          toConversationId: item.assigneeConversationId,
          toTitle: author || item.assigneeTitle,
          status: item.status,
          message,
        });
        return true;
      });
    }

    if (action === 'setPriority') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id || typeof input.priority !== 'string' || !VALID_PRIORITIES.has(input.priority)) {
        throw new Error('Invalid todo priority update');
      }
      return this._mutate((doc, nowIso) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        if (item.priority === input.priority) return false;
        item.priority = input.priority;
        item.updatedAt = nowIso;
        return true;
      });
    }

    if (action === 'setDueDate') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      if (normalizeDueDate(input.dueDate, this.now()) === undefined) throw new Error('Invalid due date');
      return this._mutate((doc, nowIso, nowMs) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        const dueDate = normalizeDueDate(input.dueDate, nowMs);
        if (dueDate === undefined) throw new Error('Invalid due date');
        if (item.dueDate === dueDate) return false;
        item.dueDate = dueDate;
        item.updatedAt = nowIso;
        return true;
      });
    }

    if (action === 'rescheduleOverdue') {
      const hasTarget = Object.hasOwn(input, 'targetDate') && input.targetDate !== undefined && input.targetDate !== '';
      if (hasTarget && !normalizeDueDate(input.targetDate, this.now())) throw new Error('Invalid due date');
      const idFilter = Array.isArray(input.ids)
        ? new Set(input.ids.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean))
        : null;
      return this._mutate((doc, nowIso, nowMs) => {
        const today = localDateString(nowMs);
        const targetDate = hasTarget ? normalizeDueDate(input.targetDate, nowMs) : today;
        if (!targetDate) throw new Error('Invalid due date');
        let moved = 0;
        for (const item of doc.items) {
          if (item.done || !item.dueDate || item.dueDate >= today) continue;
          if (idFilter && !idFilter.has(item.id)) continue;
          if (item.dueDate !== targetDate) {
            item.dueDate = targetDate;
            item.updatedAt = nowIso;
            moved++;
          }
        }
        if (moved === 0) return false;
        pushEvent(doc, nowIso, {
          type: 'note',
          message: `Rescheduled ${moved} overdue task(s) to ${targetDate}`,
        });
        return true;
      });
    }

    if (action === 'update') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      return this._mutate((doc, nowIso, nowMs) => {
        const item = doc.items.find(entry => entry.id === id);
        if (!item) throw new Error('Todo item not found');
        let changed = false;
        if (Object.hasOwn(input, 'title')) {
          const title = cleanText(input.title, MAX_TITLE_LEN);
          if (!title) throw new Error('Todo title is required');
          if (item.title !== title) { item.title = title; changed = true; }
        }
        if (Object.hasOwn(input, 'group')) {
          const group = cleanText(input.group, MAX_GROUP_LEN);
          if (item.group !== group) { item.group = group; changed = true; }
        }
        if (Object.hasOwn(input, 'note')) {
          const note = cleanText(input.note, MAX_NOTE_LEN);
          if (item.note !== note) { item.note = note; changed = true; }
        }
        if (Object.hasOwn(input, 'dueDate')) {
          const nextDue = normalizeDueDate(input.dueDate, nowMs);
          if (nextDue === undefined) throw new Error('Invalid due date');
          if (item.dueDate !== nextDue) { item.dueDate = nextDue; changed = true; }
        }
        if (Object.hasOwn(input, 'priority')) {
          if (typeof input.priority !== 'string' || !VALID_PRIORITIES.has(input.priority)) {
            throw new Error('Invalid priority');
          }
          if (item.priority !== input.priority) { item.priority = input.priority; changed = true; }
        }
        if (Object.hasOwn(input, 'tier')) {
          const nextTier = normalizeTier(input.tier, { strict: true });
          if (item.tier !== nextTier) { item.tier = nextTier; changed = true; }
        }
        if (Object.hasOwn(input, 'verifyCmd')) {
          const nextCmd = cleanText(input.verifyCmd, MAX_VERIFY_CMD_LEN);
          if ((item.verifyCmd || '') !== nextCmd) {
            item.verifyCmd = nextCmd;
            item.retryCount = 0;
            item.lastVerify = null;
            changed = true;
          }
        }
        if (Object.hasOwn(input, 'maxRetries')) {
          const nextMax = normalizeMaxRetries(input.maxRetries, { strict: true });
          if (item.maxRetries !== nextMax) { item.maxRetries = nextMax; changed = true; }
        }
        if (Object.hasOwn(input, 'status')) {
          if (typeof input.status !== 'string' || !VALID_TODO_STATUSES.has(input.status)) {
            throw new Error('Invalid todo status');
          }
          const nextDone = input.status === 'done';
          if (item.status !== input.status || item.done !== nextDone) {
            item.status = input.status;
            item.done = nextDone;
            item.completedAt = nextDone ? (item.completedAt || nowIso) : null;
            changed = true;
          }
        } else if (Object.hasOwn(input, 'done') && typeof input.done === 'boolean' && item.done !== input.done) {
          item.done = input.done;
          item.status = input.done ? 'done' : (item.dispatchedAt ? 'in_progress' : 'todo');
          item.completedAt = input.done ? nowIso : null;
          changed = true;
        }
        if (Object.hasOwn(input, 'assigneeConversationId')) {
          const clearing = input.assigneeConversationId === null || input.assigneeConversationId === '';
          const nextAssignee = clearing ? null : normalizeConversationId(input.assigneeConversationId);
          if (!clearing && !nextAssignee) throw new Error('Invalid conversation ID');
          const sameAssignee = item.assigneeConversationId === nextAssignee;
          const nextTitle = nextAssignee
            ? cleanText(Object.hasOwn(input, 'assigneeTitle') ? input.assigneeTitle : (sameAssignee ? item.assigneeTitle : ''), MAX_ASSIGNEE_TITLE_LEN)
            : '';
          if (item.assigneeConversationId !== nextAssignee || item.assigneeTitle !== nextTitle) {
            item.assigneeConversationId = nextAssignee;
            item.assigneeTitle = nextTitle;
            changed = true;
          }
        } else if (Object.hasOwn(input, 'assigneeTitle') && item.assigneeConversationId) {
          const nextTitle = cleanText(input.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN);
          if (item.assigneeTitle !== nextTitle) { item.assigneeTitle = nextTitle; changed = true; }
        }
        if ((item.done || item.status === 'done') && item.tier === 'verify' && !item.verifyCmd) {
          throw new Error('Verification command is required for verify-tier task');
        }
        if (changed) item.updatedAt = nowIso;
        return changed;
      });
    }

    if (action === 'delete') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const hard = input.hard === true;
      const fromConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        const idx = doc.items.findIndex(entry => entry.id === id);
        if (idx < 0) return false;
        const [removed] = doc.items.splice(idx, 1);
        if (!hard) {
          if (!Array.isArray(doc.trash)) doc.trash = [];
          doc.trash = doc.trash.filter(entry => entry.id !== removed.id);
          doc.trash.unshift({ ...removed, deletedAt: nowIso });
          if (doc.trash.length > MAX_TRASH_ITEMS) doc.trash.length = MAX_TRASH_ITEMS;
        }
        pushEvent(doc, nowIso, {
          type: hard ? 'purge' : 'delete',
          todoId: removed.id,
          todoTitle: removed.title,
          fromConversationId: fromConv,
          toConversationId: removed.assigneeConversationId,
          toTitle: removed.assigneeTitle,
          status: removed.status,
          message: hard ? 'Permanently deleted' : 'Moved to trash',
        });
        return true;
      });
    }

    if (action === 'restore') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const fromConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        if (!Array.isArray(doc.trash)) doc.trash = [];
        const idx = doc.trash.findIndex(entry => entry.id === id);
        if (idx < 0) throw new Error('Trash item not found');
        const trashed = doc.trash[idx];
        ensureCapacityForNewItem(doc, !trashed.done);
        doc.trash.splice(idx, 1);
        const { deletedAt: _ignored, ...restored } = trashed;
        if (doc.items.some(entry => entry.id === restored.id)) {
          restored.id = randomUUID().slice(0, 8);
        }
        restored.updatedAt = nowIso;
        doc.items.unshift(restored);
        pushEvent(doc, nowIso, {
          type: 'restore',
          todoId: restored.id,
          todoTitle: restored.title,
          fromConversationId: fromConv,
          toConversationId: restored.assigneeConversationId,
          toTitle: restored.assigneeTitle,
          status: restored.status,
          message: 'Restored from trash',
        });
        return true;
      });
    }

    if (action === 'purge') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      const fromConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        if (!Array.isArray(doc.trash)) doc.trash = [];
        const idx = doc.trash.findIndex(entry => entry.id === id);
        if (idx < 0) return false;
        const [purged] = doc.trash.splice(idx, 1);
        pushEvent(doc, nowIso, {
          type: 'purge',
          todoId: purged.id,
          todoTitle: purged.title,
          fromConversationId: fromConv,
          status: purged.status,
          message: 'Permanently deleted from trash',
        });
        return true;
      });
    }

    if (action === 'emptyTrash') {
      const fromConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        if (!Array.isArray(doc.trash) || doc.trash.length === 0) return false;
        const count = doc.trash.length;
        doc.trash = [];
        pushEvent(doc, nowIso, {
          type: 'purge',
          fromConversationId: fromConv,
          message: `Emptied trash (${count} item(s))`,
        });
        return true;
      });
    }

    if (action === 'clearCompleted') {
      const hasBefore = Object.hasOwn(input, 'beforeDate') && input.beforeDate !== null && input.beforeDate !== undefined && input.beforeDate !== '';
      if (hasBefore && !normalizeDueDate(input.beforeDate, this.now())) throw new Error('Invalid due date');
      const keepDays = Object.hasOwn(input, 'keepDays') && input.keepDays !== null && input.keepDays !== undefined
        ? Number(input.keepDays)
        : null;
      if (keepDays !== null && (!Number.isInteger(keepDays) || keepDays < 0 || keepDays > 3650)) {
        throw new Error('Invalid due date');
      }
      return this._mutate((doc, _nowIso, nowMs) => {
        const before = doc.items.length;
        let cutoffDate = null;
        if (hasBefore) {
          cutoffDate = normalizeDueDate(input.beforeDate, nowMs);
          if (!cutoffDate) throw new Error('Invalid due date');
        } else if (keepDays !== null && keepDays > 0) {
          const dt = new Date(nowMs);
          dt.setDate(dt.getDate() - keepDays);
          cutoffDate = localDateString(dt.getTime());
        }
        doc.items = doc.items.filter(entry => {
          if (!entry.done) return true;
          if (!cutoffDate) return false;
          const completedTs = Date.parse(entry.completedAt || entry.updatedAt || entry.createdAt);
          if (!Number.isFinite(completedTs)) return false;
          return localDateString(completedTs) >= cutoffDate;
        });
        return doc.items.length !== before;
      });
    }

    if (action === 'sync') {
      if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_SYNC_BATCH) {
        throw new Error('Invalid sync batch');
      }
      const defaultSource = normalizeSource(input.source, 'ai');
      const defaultConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso, nowMs) => {
        let changed = false;
        for (const raw of input.items) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const title = cleanText(raw.title, MAX_TITLE_LEN);
          if (!title) continue;
          const key = normalizeTodoTitle(title);
          const rawStatus = typeof raw.status === 'string' && VALID_TODO_STATUSES.has(raw.status) ? raw.status : null;
          const wantDone = rawStatus ? rawStatus === 'done' : raw.done === true;
          const existing = doc.items.find(entry => normalizeTodoTitle(entry.title) === key && !entry.done)
            || (wantDone ? doc.items.find(entry => normalizeTodoTitle(entry.title) === key) : null);
          if (existing) {
            let itemChanged = false;
            if (Object.hasOwn(raw, 'priority') && VALID_PRIORITIES.has(raw.priority) && existing.priority !== raw.priority) {
              existing.priority = raw.priority; itemChanged = true;
            }
            if (Object.hasOwn(raw, 'tier')) {
              const t = normalizeTier(raw.tier);
              if (existing.tier !== t) { existing.tier = t; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'verifyCmd')) {
              const vc = cleanText(raw.verifyCmd, MAX_VERIFY_CMD_LEN);
              if ((existing.verifyCmd || '') !== vc) {
                existing.verifyCmd = vc;
                existing.retryCount = 0;
                existing.lastVerify = null;
                itemChanged = true;
              }
            }
            if (Object.hasOwn(raw, 'maxRetries')) {
              const mr = normalizeMaxRetries(raw.maxRetries);
              if (existing.maxRetries !== mr) { existing.maxRetries = mr; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'group')) {
              const g = cleanText(raw.group, MAX_GROUP_LEN);
              if (g && existing.group !== g) { existing.group = g; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'note')) {
              const n = cleanText(raw.note, MAX_NOTE_LEN);
              if (n && existing.note !== n) { existing.note = n; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'dueDate') && raw.dueDate !== null && raw.dueDate !== '') {
              const d = normalizeDueDate(raw.dueDate, nowMs);
              if (d !== undefined && existing.dueDate !== d) { existing.dueDate = d; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'assigneeConversationId')) {
              const aid = normalizeConversationId(raw.assigneeConversationId);
              if (aid && existing.assigneeConversationId !== aid) {
                existing.assigneeConversationId = aid;
                existing.assigneeTitle = cleanText(raw.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN);
                itemChanged = true;
              }
            }
            if (rawStatus && existing.status !== rawStatus) {
              if (rawStatus === 'done' && existing.tier === 'verify' && !existing.verifyCmd) {
                throw new Error('Verification command is required for verify-tier task');
              }
              existing.status = rawStatus;
              existing.done = rawStatus === 'done';
              existing.completedAt = existing.done ? (existing.completedAt || nowIso) : null;
              itemChanged = true;
            } else if (wantDone && !existing.done) {
              if (existing.tier === 'verify' && !existing.verifyCmd) {
                throw new Error('Verification command is required for verify-tier task');
              }
              existing.done = true;
              existing.status = 'done';
              existing.completedAt = nowIso;
              itemChanged = true;
            }
            if (itemChanged) {
              existing.updatedAt = nowIso;
              changed = true;
            }
          } else {
            ensureCapacityForNewItem(doc, !wantDone);
            const status = wantDone ? 'done' : (rawStatus || 'todo');
            const newTier = normalizeTier(raw.tier);
            const newVerifyCmd = cleanText(raw.verifyCmd, MAX_VERIFY_CMD_LEN);
            if (wantDone && newTier === 'verify' && !newVerifyCmd) {
              throw new Error('Verification command is required for verify-tier task');
            }
            const assigneeConversationId = normalizeConversationId(raw.assigneeConversationId);
            const assigneeTitle = assigneeConversationId ? cleanText(raw.assigneeTitle, MAX_ASSIGNEE_TITLE_LEN) : '';
            const parsedDue = Object.hasOwn(raw, 'dueDate') ? normalizeDueDate(raw.dueDate, nowMs) : null;
            const dueDate = parsedDue === undefined ? null : parsedDue;
            doc.items.unshift({
              id: randomUUID().slice(0, 8),
              title,
              done: wantDone,
              status,
              priority: normalizePriority(raw.priority),
              tier: newTier,
              verifyCmd: newVerifyCmd,
              maxRetries: normalizeMaxRetries(raw.maxRetries),
              retryCount: 0,
              lastVerify: null,
              group: cleanText(raw.group, MAX_GROUP_LEN),
              note: cleanText(raw.note, MAX_NOTE_LEN),
              dueDate,
              source: normalizeSource(raw.source, defaultSource),
              conversationId: normalizeConversationId(raw.conversationId) || defaultConv,
              assigneeConversationId,
              assigneeTitle,
              dispatchedAt: null,
              dispatchCount: 0,
              reports: [],
              createdAt: nowIso,
              updatedAt: nowIso,
              completedAt: wantDone ? nowIso : null,
            });
            changed = true;
          }
        }
        return changed;
      });
    }

    throw new Error('Unsupported todo action');
  }
}

// Global persisted todo store shared across Antigravity windows, UI popup, and AI CLI.
import { readFile, mkdir, open, rename, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { platformPaths } from './platform.mjs';

const SCHEMA_VERSION = 1;
const MAX_ITEMS = 200;
const MAX_TITLE_LEN = 140;
const MAX_GROUP_LEN = 24;
const MAX_NOTE_LEN = 240;
const MAX_SYNC_BATCH = 50;
const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 15000;
const REAP_STALE_MS = 10000;
const WIN_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SAFE_ERROR_MESSAGES = new Set([
  'Invalid todo request',
  'Unsupported todo action',
  'Todo title is required',
  'Todo list is full',
  'Todo ID is required',
  'Todo item not found',
  'Invalid todo priority update',
  'Invalid priority',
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
const VALID_PRIORITIES = new Set(['high', 'normal', 'low']);
const VALID_SOURCES = new Set(['manual', 'ai']);
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

export const VALID_TODO_ACTIONS = new Set([
  'list',
  'add',
  'toggle',
  'update',
  'delete',
  'clearCompleted',
  'setPriority',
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

function normalizeConversationId(raw) {
  return typeof raw === 'string' && GUID_RE.test(raw.trim()) ? raw.trim().toLowerCase() : null;
}

function normalizeIso(raw, fallback) {
  if (typeof raw === 'string' && Number.isFinite(Date.parse(raw))) return raw;
  return fallback;
}

function sanitizeStoredItem(raw, nowIso) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = cleanText(raw.title, MAX_TITLE_LEN);
  if (!title) return null;
  const id = typeof raw.id === 'string' && /^[a-z0-9_-]{4,64}$/i.test(raw.id.trim())
    ? raw.id.trim()
    : randomUUID().slice(0, 8);
  const done = raw.done === true;
  const createdAt = normalizeIso(raw.createdAt, nowIso);
  const updatedAt = normalizeIso(raw.updatedAt, createdAt);
  const completedAt = done ? normalizeIso(raw.completedAt, updatedAt) : null;
  return {
    id,
    title,
    done,
    priority: normalizePriority(raw.priority),
    group: cleanText(raw.group, MAX_GROUP_LEN),
    note: cleanText(raw.note, MAX_NOTE_LEN),
    source: normalizeSource(raw.source),
    conversationId: normalizeConversationId(raw.conversationId),
    createdAt,
    updatedAt,
    completedAt,
  };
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

function buildView(doc) {
  const items = sortItems(doc.items || []);
  let activeCount = 0;
  let doneCount = 0;
  let aiCount = 0;
  const groupCounts = new Map();
  for (const item of items) {
    if (item.done) doneCount++;
    else activeCount++;
    if (item.source === 'ai') aiCount++;
    if (item.group) {
      groupCounts.set(item.group, (groupCounts.get(item.group) || 0) + (item.done ? 0 : 1));
    }
  }
  const groups = [...groupCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([name]) => name);
  return {
    schema: SCHEMA_VERSION,
    revision: doc.revision,
    updatedAt: doc.updatedAt,
    items,
    activeCount,
    doneCount,
    aiCount,
    groups,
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
    return { schema: SCHEMA_VERSION, revision: 0, updatedAt: null, items: [] };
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
    const nowIso = new Date(this.now()).toISOString();
    const seenIds = new Set();
    const items = [];
    for (const entry of parsed.items) {
      const clean = sanitizeStoredItem(entry, nowIso);
      if (!clean) continue;
      if (seenIds.has(clean.id)) clean.id = randomUUID().slice(0, 8);
      seenIds.add(clean.id);
      items.push(clean);
      if (items.length >= MAX_ITEMS) break;
    }
    return {
      schema: SCHEMA_VERSION,
      revision: Number.isSafeInteger(parsed.revision) && parsed.revision >= 0 ? parsed.revision : 0,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      items,
    };
  }

  async get() {
    await this.queue;
    let st = null;
    try {
      st = await stat(this.file);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const empty = buildView(this._emptyDoc());
        this._cache = empty;
        this._cacheStat = null;
        return empty;
      }
      throw new Error('Todos could not be read');
    }
    if (
      this._cache &&
      this._cacheStat &&
      this._cacheStat.mtimeMs === st.mtimeMs &&
      this._cacheStat.size === st.size &&
      this._cacheStat.ino === st.ino
    ) {
      return this._cache;
    }
    const doc = await this._readDiskFresh();
    const view = buildView(doc);
    this._cache = view;
    this._cacheStat = { mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
    return view;
  }

  async snapshot() {
    try {
      return await this.get();
    } catch (err) {
      return {
        ...buildView(this._emptyDoc()),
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
      const changed = mutator(doc, nowIso);
      if (changed) {
        doc.revision = Math.max(nowMs, (doc.revision || 0) + 1);
        doc.updatedAt = nowIso;
        doc.items = sortItems(doc.items);
        await this._writeAtomic(doc);
      }
      const view = buildView(doc);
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

    if (action === 'add') {
      const title = cleanText(input.title, MAX_TITLE_LEN);
      if (!title) throw new Error('Todo title is required');
      const priority = normalizePriority(input.priority);
      const group = cleanText(input.group, MAX_GROUP_LEN);
      const note = cleanText(input.note, MAX_NOTE_LEN);
      const source = normalizeSource(input.source);
      const conversationId = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        if (doc.items.length >= MAX_ITEMS) throw new Error('Todo list is full');
        const id = randomUUID().slice(0, 8);
        doc.items.unshift({
          id,
          title,
          done: false,
          priority,
          group,
          note,
          source,
          conversationId,
          createdAt: nowIso,
          updatedAt: nowIso,
          completedAt: null,
        });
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
        item.done = nextDone;
        item.updatedAt = nowIso;
        item.completedAt = nextDone ? nowIso : null;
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

    if (action === 'update') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      return this._mutate((doc, nowIso) => {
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
        if (Object.hasOwn(input, 'priority')) {
          if (typeof input.priority !== 'string' || !VALID_PRIORITIES.has(input.priority)) {
            throw new Error('Invalid priority');
          }
          if (item.priority !== input.priority) { item.priority = input.priority; changed = true; }
        }
        if (Object.hasOwn(input, 'done') && typeof input.done === 'boolean' && item.done !== input.done) {
          item.done = input.done;
          item.completedAt = input.done ? nowIso : null;
          changed = true;
        }
        if (changed) item.updatedAt = nowIso;
        return changed;
      });
    }

    if (action === 'delete') {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!id) throw new Error('Todo ID is required');
      return this._mutate(doc => {
        const idx = doc.items.findIndex(entry => entry.id === id);
        if (idx < 0) return false;
        doc.items.splice(idx, 1);
        return true;
      });
    }

    if (action === 'clearCompleted') {
      return this._mutate(doc => {
        const before = doc.items.length;
        doc.items = doc.items.filter(entry => !entry.done);
        return doc.items.length !== before;
      });
    }

    if (action === 'sync') {
      if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > MAX_SYNC_BATCH) {
        throw new Error('Invalid sync batch');
      }
      const defaultSource = normalizeSource(input.source, 'ai');
      const defaultConv = normalizeConversationId(input.conversationId);
      return this._mutate((doc, nowIso) => {
        let changed = false;
        for (const raw of input.items) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const title = cleanText(raw.title, MAX_TITLE_LEN);
          if (!title) continue;
          const key = normalizeTodoTitle(title);
          const wantDone = raw.done === true;
          const existing = doc.items.find(entry => normalizeTodoTitle(entry.title) === key && !entry.done)
            || (wantDone ? doc.items.find(entry => normalizeTodoTitle(entry.title) === key) : null);
          if (existing) {
            let itemChanged = false;
            if (Object.hasOwn(raw, 'priority') && VALID_PRIORITIES.has(raw.priority) && existing.priority !== raw.priority) {
              existing.priority = raw.priority; itemChanged = true;
            }
            if (Object.hasOwn(raw, 'group')) {
              const g = cleanText(raw.group, MAX_GROUP_LEN);
              if (g && existing.group !== g) { existing.group = g; itemChanged = true; }
            }
            if (Object.hasOwn(raw, 'note')) {
              const n = cleanText(raw.note, MAX_NOTE_LEN);
              if (n && existing.note !== n) { existing.note = n; itemChanged = true; }
            }
            if (wantDone && !existing.done) {
              existing.done = true; existing.completedAt = nowIso; itemChanged = true;
            }
            if (itemChanged) {
              existing.updatedAt = nowIso;
              changed = true;
            }
          } else {
            if (doc.items.length >= MAX_ITEMS) throw new Error('Todo list is full');
            doc.items.unshift({
              id: randomUUID().slice(0, 8),
              title,
              done: wantDone,
              priority: normalizePriority(raw.priority),
              group: cleanText(raw.group, MAX_GROUP_LEN),
              note: cleanText(raw.note, MAX_NOTE_LEN),
              source: normalizeSource(raw.source, defaultSource),
              conversationId: normalizeConversationId(raw.conversationId) || defaultConv,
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

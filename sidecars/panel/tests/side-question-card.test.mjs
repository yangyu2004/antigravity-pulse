import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { validatedInput } from '../../../compat/runtime-ui.mjs';

const require = createRequire(import.meta.url);
const installWidget = require('../../../compat/inline-widget.cjs');
const createI18n = require('../../../compat/i18n.cjs');
const createTheme = require('../../../compat/theme.cjs');

test('validatedInput whitelists up to 4 normalized extraConversationIds', () => {
  const mainId = '11111111-1111-1111-1111-111111111111';
  const ids = [
    '22222222-2222-2222-2222-222222222222',
    '33333333-3333-3333-3333-333333333333',
    'invalid-id',
    '44444444-4444-4444-4444-444444444444',
    '55555555-5555-5555-5555-555555555555',
    '66666666-6666-6666-6666-666666666666',
  ];
  const parsed = validatedInput({
    conversationId: mainId,
    force: false,
    extraConversationIds: ids.map(s => s.toUpperCase()),
  });
  assert.deepEqual(parsed.extraConversationIds, [
    '22222222-2222-2222-2222-222222222222',
    '33333333-3333-3333-3333-333333333333',
    '44444444-4444-4444-4444-444444444444',
    '55555555-5555-5555-5555-555555555555',
  ]);
  assert.deepEqual(validatedInput({ conversationId: null, extraConversationIds: ['bad'] }), {
    conversationId: null,
    force: false,
  });
});

function createTestDom({ pathname = '/c/11111111-1111-1111-1111-111111111111' } = {}) {
  const splitSelector = sel => sel.split(',').map(s => s.trim()).filter(Boolean);

  function matchesSimple(el, part) {
    if (!el || el.nodeType !== 1) return false;
    let rem = part.trim();
    if (!rem) return false;
    if (rem.startsWith('*')) rem = rem.slice(1);
    const notM = rem.match(/:not\(([^)]+)\)/);
    if (notM) {
      if (matchesSimple(el, notM[1])) return false;
      rem = rem.replace(notM[0], '');
    }
    const tagM = rem.match(/^([a-zA-Z0-9_-]+)/);
    if (tagM) {
      if (el.localName !== tagM[1].toLowerCase()) return false;
      rem = rem.slice(tagM[1].length);
    }
    while (rem.length) {
      if (rem[0] === '#') {
        const m = rem.slice(1).match(/^([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rem = rem.slice(1 + m[1].length);
      } else if (rem[0] === '.') {
        const m = rem.slice(1).match(/^([a-zA-Z0-9_-]+)/);
        if (!m || !el.classList.contains(m[1])) return false;
        rem = rem.slice(1 + m[1].length);
      } else if (rem[0] === '[') {
        const end = rem.indexOf(']');
        if (end === -1) return false;
        const inner = rem.slice(1, end);
        rem = rem.slice(end + 1);
        const eqIdx = inner.indexOf('=');
        if (eqIdx === -1) {
          if (!el.hasAttribute(inner)) return false;
        } else {
          let attrName = inner.slice(0, eqIdx);
          const op = attrName.endsWith('^') || attrName.endsWith('*') ? attrName.slice(-1) : '';
          if (op) attrName = attrName.slice(0, -1);
          const expected = inner.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
          const actual = el.getAttribute(attrName);
          if (actual === null) return false;
          if (op === '^' && !actual.startsWith(expected)) return false;
          else if (op === '*' && !actual.includes(expected)) return false;
          else if (!op && actual !== expected) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  function matchesSelector(el, sel, rootScope = null) {
    for (let raw of splitSelector(sel)) {
      let scopeDirect = false;
      if (raw.startsWith(':scope > ')) {
        scopeDirect = true;
        raw = raw.slice(':scope > '.length);
      }
      if (scopeDirect && rootScope && el.parentElement !== rootScope) continue;
      if (!raw.includes(' ')) {
        if (matchesSimple(el, raw)) return true;
        continue;
      }
      const tokens = raw.split(/\s+/);
      if (!matchesSimple(el, tokens[tokens.length - 1])) continue;
      let cur = el.parentElement;
      let ti = tokens.length - 2;
      while (cur && ti >= 0) {
        if (matchesSimple(cur, tokens[ti])) ti--;
        cur = cur.parentElement;
      }
      if (ti < 0) return true;
    }
    return false;
  }

  class MiniClassList {
    constructor(el) { this.el = el; }
    _list() { return (this.el.getAttribute('class') || '').split(/\s+/).filter(Boolean); }
    contains(c) { return this._list().includes(c); }
    add(...cs) {
      const s = new Set(this._list());
      for (const c of cs) s.add(c);
      this.el.setAttribute('class', [...s].join(' '));
    }
    remove(...cs) {
      const s = new Set(this._list());
      for (const c of cs) s.delete(c);
      this.el.setAttribute('class', [...s].join(' '));
    }
    toggle(c, force) {
      const has = this.contains(c);
      const want = force === undefined ? !has : Boolean(force);
      if (want) this.add(c);
      else this.remove(c);
      return want;
    }
  }

  class MiniElement {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.localName = tag.toLowerCase();
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.childNodes = [];
      this.parentElement = null;
      this.hidden = false;
      this.inert = false;
      this.disabled = false;
      this.value = '';
      this._text = '';
      this._html = '';
      this._rect = { left: 150, top: 658, width: 220, height: 28, right: 370, bottom: 686 };
      this._listeners = new Map();
      this.style = {
        _props: new Map(),
        cssText: '',
        visibility: '',
        setProperty(k, v) { this._props.set(k, String(v)); },
        getPropertyValue(k) { return this._props.get(k) || ''; },
        removeProperty(k) { this._props.delete(k); },
      };
      this.classList = new MiniClassList(this);
      this.dataset = new Proxy({}, {
        get: (_, k) => this.getAttribute('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase())) ?? undefined,
        set: (_, k, v) => { this.setAttribute('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase()), String(v)); return true; },
        deleteProperty: (_, k) => { this.removeAttribute('data-' + String(k).replace(/[A-Z]/g, m => '-' + m.toLowerCase())); return true; },
      });
      for (const [k, v] of Object.entries(attrs)) this.setAttribute(k, v);
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(v) { this.setAttribute('id', v); }
    get className() { return this.getAttribute('class') || ''; }
    set className(v) { this.setAttribute('class', v); }
    get children() { return this.childNodes.filter(c => c.nodeType === 1); }
    get childElementCount() { return this.children.length; }
    get previousElementSibling() {
      if (!this.parentElement) return null;
      const sibs = this.parentElement.children;
      const i = sibs.indexOf(this);
      return i > 0 ? sibs[i - 1] : null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const sibs = this.parentElement.childNodes;
      const i = sibs.indexOf(this);
      return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.documentElement || cur === doc.body || cur._isShadowRoot) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map(c => c.textContent).join('');
      return this._text;
    }
    set textContent(v) { this.childNodes = []; this._text = String(v); }
    get innerHTML() { return this._html; }
    set innerHTML(v) {
      this._html = String(v);
      this._applyMarkup(this._html);
    }
    _applyMarkup(html) {
      this.childNodes = [];
      if (html.includes('data-card="todos"')) {
        const bar = new MiniElement('div', { class: 'bar' });
        for (const card of ['speed', 'cache', 'context', 'todos']) {
          const c = new MiniElement('button', { class: 'chip', 'data-card': card });
          if (card === 'todos') {
            c.id = 'todo-chip';
            c.hidden = true;
            c.append(new MiniElement('strong', { id: 'todo-count' }));
          }
          bar.append(c);
        }
        this.append(bar);
        const todosCard = new MiniElement('section', { class: 'card todos-card', id: 'todos-card' });
        todosCard.hidden = true;
        const heading = new MiniElement('div', { class: 'heading' });
        todosCard.append(heading);
        for (const [tag, id, attrs] of [
          ['span', 'todo-summary', {}],
          ['button', 'todo-refresh-btn', { class: 'refresh' }],
          ['button', 'todo-close-btn', { class: 'todo-close' }],
          ['input', 'todo-input', { class: 'todo-input' }],
          ['button', 'todo-add-btn', { class: 'todo-add-btn' }],
          ['input', 'todo-group-input', { class: 'todo-group-input' }],
          ['datalist', 'todo-group-datalist', {}],
          ['button', 'todo-prio-btn', { class: 'todo-prio-toggle', 'data-priority': 'normal' }],
          ['button', 'todo-tab-active', { class: 'todo-tab', 'data-todo-filter': 'active' }],
          ['button', 'todo-tab-all', { class: 'todo-tab', 'data-todo-filter': 'all' }],
          ['button', 'todo-tab-done', { class: 'todo-tab', 'data-todo-filter': 'done' }],
          ['div', 'todo-group-bar', { class: 'todo-groups' }],
          ['p', 'todo-error', { class: 'todo-error' }],
          ['div', 'todo-list', { class: 'todo-list' }],
          ['button', 'todo-extract-btn', { class: 'todo-extract-btn' }],
          ['button', 'todo-clear-done-btn', { class: 'todo-clear-btn' }],
        ]) {
          const el = new MiniElement(tag, { id, ...attrs });
          if (['todo-group-bar', 'todo-error', 'todo-clear-done-btn'].includes(id)) el.hidden = true;
          todosCard.append(el);
        }
        this.append(todosCard);
        for (const id of ['dot', 'tps', 'session-tps', 'latest-tps', 'samples', 'model-time', 'tool-time', 'ttft', 'tokens', 'rate-note', 'cache-rate', 'cache-detail-rate', 'cache-total', 'cache-coverage', 'cache-read', 'cache-miss', 'cache-write', 'cache-output', 'cache-write-row', 'task-own-row', 'task-subagents-row', 'task-subagents-label', 'cache-note', 'usage-today', 'usage-month', 'context-percent', 'context-ring', 'context-summary', 'context-tokens', 'context-model', 'context-fill', 'group-trigger', 'group-menu', 'five-balance', 'five-fill', 'five-track', 'five-reset', 'five-countdown', 'five-note', 'week-balance', 'week-fill', 'week-track', 'week-reset', 'week-countdown', 'week-note', 'usage-today-label', 'usage-month-label', 'usage-open-label', 'speed-card', 'cache-card', 'context-card']) {
          const el = new MiniElement('div', { id });
          if (id.endsWith('-card')) { el.className = 'card'; el.hidden = true; }
          this.append(el);
        }
        return;
      }
      if (html.includes('todo-item') && html.includes('data-todo-id')) {
        for (const m of html.matchAll(/<div class="(todo-item(?:\s+done|\s+editing)?)" data-todo-id="([^"]+)">([\s\S]*?)(?=<div class="todo-item(?:\s+done|\s+editing)?" data-todo-id=|$)/g)) {
          const item = new MiniElement('div', { class: m[1], 'data-todo-id': m[2] });
          const titleM = m[3].match(/<div class="todo-item-title">([^<]*)<\/div>/);
          if (titleM) {
            const tEl = new MiniElement('div', { class: 'todo-item-title' });
            tEl.textContent = titleM[1];
            item.append(tEl);
          }
          for (const bm of m[3].matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) {
            const btn = new MiniElement('button');
            for (const am of bm[1].matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) btn.setAttribute(am[1], am[2]);
            btn.textContent = bm[2].replace(/<[^>]+>/g, '');
            item.append(btn);
          }
          this.append(item);
        }
        return;
      }
      if (html.includes('todo-group-pill')) {
        for (const m of html.matchAll(/<button[^>]*data-todo-group="([^"]+)"[^>]*aria-pressed="([^"]+)"[^>]*>([^<]*)<\/button>/g)) {
          const b = new MiniElement('button', { class: 'todo-group-pill', 'data-todo-group': m[1], 'aria-pressed': m[2] });
          b.textContent = m[3];
          this.append(b);
        }
        return;
      }
      if (html.includes('todo-empty')) {
        const emptyM = html.match(/<div class="todo-empty">([^<]*)<\/div>/);
        const d = new MiniElement('div', { class: 'todo-empty' });
        d.textContent = emptyM ? emptyM[1] : '';
        this.append(d);
        return;
      }
      if (html.includes('guide-heading')) {
        const h = new MiniElement('div', { class: 'guide-heading' });
        const st = new MiniElement('strong');
        const sp = new MiniElement('span');
        st.append(sp); h.append(st);
        const go = new MiniElement('div', { id: 'guide-open' });
        const hs = new MiniElement('span', { lang: 'zh-CN' });
        go.append(hs);
        const gc = new MiniElement('button', { id: 'guide-close' });
        const gsn = new MiniElement('div', { id: 'guide-save-note' });
        this.append(h, go, gc, gsn);
        return;
      }
      for (const m of html.matchAll(/id="([^"]+)"/g)) {
        this.append(new MiniElement('div', { id: m[1] }));
      }
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'hidden') this.hidden = true;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k) || (k === 'hidden' && this.hidden); }
    removeAttribute(k) {
      this.attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.childNodes.push(n);
      }
    }
    prepend(...nodes) {
      for (const n of [...nodes].reverse()) {
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.childNodes.unshift(n);
      }
    }
    insertBefore(newNode, refNode) {
      if (newNode.parentElement) newNode.remove();
      newNode.parentElement = this;
      const idx = refNode ? this.childNodes.indexOf(refNode) : -1;
      if (idx === -1) this.childNodes.push(newNode);
      else this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    after(...nodes) {
      if (!this.parentElement) return;
      const sibs = this.parentElement.childNodes;
      let idx = sibs.indexOf(this);
      for (const n of nodes) {
        if (n.parentElement) n.remove();
        n.parentElement = this.parentElement;
        idx = sibs.indexOf(this) + 1;
        sibs.splice(idx, 0, n);
      }
    }
    remove() {
      if (!this.parentElement) return;
      const i = this.parentElement.childNodes.indexOf(this);
      if (i !== -1) this.parentElement.childNodes.splice(i, 1);
      this.parentElement = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(sel) { return matchesSelector(this, sel); }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = n => {
        for (const c of n.children) {
          if (matchesSelector(c, sel, this)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    getElementById(id) { return this.querySelector(`#${id}`); }
    getBoundingClientRect() { return { ...this._rect }; }
    getClientRects() { return this.hidden ? [] : [this.getBoundingClientRect()]; }
    get scrollWidth() { return this._rect.width; }
    get clientWidth() { return this._rect.width; }
    get scrollHeight() { return 180; }
    get offsetHeight() { return 180; }
    get clientHeight() { return 180; }
    attachShadow() {
      const sr = new MiniElement('shadow-root');
      sr._isShadowRoot = true;
      sr.host = this;
      this.shadowRoot = sr;
      return sr;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    }
    dispatchEvent(event) {
      const ev = {
        bubbles: true,
        cancelable: true,
        target: this,
        currentTarget: this,
        defaultPrevented: false,
        _stopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this._stopped = true; },
        composedPath() {
          const path = [];
          let cur = this.target;
          while (cur) {
            path.push(cur);
            cur = cur.parentElement || cur.host || null;
          }
          return path;
        },
        ...event,
      };
      let cur = this;
      while (cur) {
        ev.currentTarget = cur;
        for (const fn of [...(cur._listeners?.get(ev.type) || [])]) fn(ev);
        if (ev._stopped || !ev.bubbles) break;
        cur = cur.parentElement || cur.host || null;
      }
      return !ev.defaultPrevented;
    }
    click() { this.dispatchEvent({ type: 'click', bubbles: true }); }
    focus() { doc.activeElement = this; }
    getContext() { return null; }
  }

  const doc = {
    documentElement: new MiniElement('html'),
    body: new MiniElement('body'),
    readyState: 'complete',
    hidden: false,
    activeElement: null,
    _listeners: new Map(),
    createElement: tag => new MiniElement(tag),
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    getElementById(id) { return this.body.getElementById(id); },
    querySelector(sel) { return this.body.querySelector(sel); },
    querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this._listeners.get(type);
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    execCommand: () => false,
  };
  doc.documentElement.append(doc.body);

  function makeComposer() {
    const box = new MiniElement('div', { 'data-testid': 'agent-input-box' });
    box._rect = { left: 10, top: 600, width: 900, height: 96, right: 910, bottom: 696 };
    const editor = new MiniElement('div', { role: 'textbox', contenteditable: 'true' });
    editor._rect = { left: 16, top: 608, width: 880, height: 42, right: 896, bottom: 650 };
    const row = new MiniElement('div');
    row._rect = { left: 16, top: 656, width: 880, height: 32, right: 896, bottom: 688 };
    const branch = new MiniElement('div');
    branch._rect = { left: 16, top: 658, width: 120, height: 28, right: 136, bottom: 686 };
    const model = new MiniElement('button', { 'data-testid': 'model-selector-trigger', 'aria-label': 'Select model, current: Gemini' });
    model._rect = { left: 16, top: 658, width: 110, height: 28, right: 126, bottom: 686 };
    model.textContent = 'Gemini';
    branch.append(model);
    const sendBtn = new MiniElement('button', { 'data-testid': 'input-send-button', 'aria-label': 'Send' });
    sendBtn._rect = { left: 860, top: 658, width: 28, height: 28, right: 888, bottom: 686 };
    row.append(branch, sendBtn);
    box.append(editor, row);
    return { box, editor, row, branch, model, sendBtn };
  }

  return { doc, MiniElement, makeComposer, pathname };
}

async function withMockBrowser(setup, run) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    innerWidth: globalThis.innerWidth,
    innerHeight: globalThis.innerHeight,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    MutationObserver: globalThis.MutationObserver,
    ResizeObserver: globalThis.ResizeObserver,
    matchMedia: globalThis.matchMedia,
    InputEvent: globalThis.InputEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    ClipboardEvent: globalThis.ClipboardEvent,
    DataTransfer: globalThis.DataTransfer,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const timers = new Set();
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = origSetInterval(fn, ms, ...args);
    id?.unref?.();
    timers.add(id);
    return id;
  };
  globalThis.clearInterval = id => {
    timers.delete(id);
    return origClearInterval(id);
  };
  const { doc, MiniElement, makeComposer, pathname } = setup();
  doc.elementFromPoint = () => null;
  const win = {
    location: { pathname, origin: 'https://127.0.0.1:53391' },
    __agPulseI18nFactory: createI18n,
    __agPulseThemeFactory: createTheme,
    innerWidth: 1440,
    innerHeight: 900,
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.location = win.location;
  globalThis.innerWidth = 1440;
  globalThis.innerHeight = 900;
  globalThis.HTMLElement = MiniElement;
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4 };
  globalThis.getComputedStyle = el => ({
    display: el.hidden ? 'none' : 'flex',
    visibility: 'visible',
    gap: '4px',
    flexWrap: 'nowrap',
    flexDirection: 'row',
    overflowX: 'visible',
    overflow: 'visible',
    colorScheme: 'dark',
    backgroundColor: 'rgb(23, 24, 26)',
    color: 'rgb(220, 220, 220)',
    getPropertyValue: () => '',
  });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  globalThis.InputEvent = class { constructor(type, init = {}) { Object.assign(this, { type, ...init }); } };
  globalThis.KeyboardEvent = class { constructor(type, init = {}) { Object.assign(this, { type, ...init }); } };
  globalThis.DataTransfer = class {
    constructor() { this._data = new Map(); }
    setData(k, v) { this._data.set(k, String(v)); }
    getData(k) { return this._data.get(k) || ''; }
  };
  globalThis.ClipboardEvent = class { constructor(type, init = {}) { Object.assign(this, { type, ...init }); } };
  try {
    await run({ win, doc, MiniElement, makeComposer });
  } finally {
    try { win.__agPulseDispose?.(); } catch {}
    for (const id of timers) origClearInterval(id);
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
}

test('widget removes stale inline chat step cards and never injects new ones into agent-response', async () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  await withMockBrowser(() => createTestDom({ pathname: `/c/${convId}` }), async ({ win, doc, MiniElement, makeComposer }) => {
    const view = new MiniElement('div', { 'data-testid': 'conversation-view', 'data-cascade-id': convId });
    const resp = new MiniElement('div', { 'data-testid': 'agent-response' });
    const staleCard = new MiniElement('div', { class: 'ag-pulse-inline-chat-host' });
    resp.append(staleCard);
    const comp = makeComposer();
    view.append(resp, comp.box);
    doc.body.append(view);

    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => ({
        connection: 'live',
        groups: [],
        speed: null,
        todos: { schema: 1, revision: 1, updatedAt: null, items: [], activeCount: 0, doneCount: 0, aiCount: 0, groups: [] },
      }),
    };

    installWidget();
    await new Promise(r => setTimeout(r, 30));

    assert.equal(doc.querySelectorAll('.ag-pulse-inline-chat-host').length, 0, 'Stale step cards must be removed and never re-injected');
    const bar = doc.getElementById('ag-pulse-status-bar');
    assert.ok(bar?.shadowRoot, 'Bottom status bar must still mount');
    assert.equal(bar.shadowRoot.getElementById('todo-chip').hidden, false, 'Todo chip must be visible when todos snapshot is present');
    assert.equal(bar.shadowRoot.getElementById('todo-count').textContent, '0');
  });
});

test('todo chip stays hidden when backend does not provide todos (IDE compatibility)', async () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  await withMockBrowser(() => createTestDom({ pathname: `/c/${convId}` }), async ({ win, doc, MiniElement, makeComposer }) => {
    const view = new MiniElement('div', { 'data-testid': 'conversation-view', 'data-cascade-id': convId });
    view.append(makeComposer().box);
    doc.body.append(view);

    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => ({ connection: 'live', groups: [], speed: null }),
    };

    installWidget();
    await new Promise(r => setTimeout(r, 30));

    const bar = doc.getElementById('ag-pulse-status-bar');
    assert.equal(bar.shadowRoot.getElementById('todo-chip').hidden, true);
  });
});

test('todo organizer popup supports add, toggle, group filter, clear done, and safe chat extraction', async () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  const items = [
    { id: 'ai000001', title: '核对 2.36 兼容', done: false, priority: 'high', group: '发布', note: 'AI 提取', source: 'ai', conversationId: convId, createdAt: '2026-12-01T06:00:00.000Z', updatedAt: '2026-12-01T06:00:00.000Z', completedAt: null },
  ];
  let rev = 1;
  const makeSnap = () => ({
    schema: 1,
    revision: rev,
    updatedAt: '2026-12-01T06:00:00.000Z',
    items: [...items],
    activeCount: items.filter(i => !i.done).length,
    doneCount: items.filter(i => i.done).length,
    aiCount: items.filter(i => i.source === 'ai').length,
    groups: [...new Set(items.map(i => i.group).filter(Boolean))],
  });
  const actions = [];

  await withMockBrowser(() => createTestDom({ pathname: `/c/${convId}` }), async ({ win, doc, MiniElement, makeComposer }) => {
    const view = new MiniElement('div', { 'data-testid': 'conversation-view', 'data-cascade-id': convId });
    const comp = makeComposer();
    let sentCount = 0;
    comp.sendBtn.addEventListener('click', () => { sentCount++; });
    comp.editor.addEventListener('beforeinput', e => {
      if (e.inputType === 'insertText') comp.editor.textContent += e.data;
    });
    view.append(comp.box);
    doc.body.append(view);

    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => ({ connection: 'live', groups: [], speed: null, todos: makeSnap() }),
      todoAction: async input => {
        actions.push(input);
        rev++;
        if (input.action === 'add') {
          items.unshift({
            id: `man0000${rev}`,
            title: input.title,
            done: false,
            priority: input.priority || 'normal',
            group: input.group || '',
            note: '',
            source: 'manual',
            conversationId: input.conversationId || null,
            createdAt: '2026-12-01T06:01:00.000Z',
            updatedAt: '2026-12-01T06:01:00.000Z',
            completedAt: null,
          });
        } else if (input.action === 'toggle') {
          const item = items.find(i => i.id === input.id);
          if (item) item.done = !item.done;
        } else if (input.action === 'clearCompleted') {
          for (let i = items.length - 1; i >= 0; i--) if (items[i].done) items.splice(i, 1);
        }
        return makeSnap();
      },
    };

    installWidget();
    await new Promise(r => setTimeout(r, 30));

    const sr = doc.getElementById('ag-pulse-status-bar').shadowRoot;
    const chip = sr.getElementById('todo-chip');
    assert.equal(sr.getElementById('todo-count').textContent, '1');
    assert.equal(chip.classList.contains('has-high'), true);

    // Open popup and add a manual todo
    chip.click();
    assert.equal(sr.getElementById('todos-card').hidden, false);
    const input = sr.getElementById('todo-input');
    const groupInput = sr.getElementById('todo-group-input');
    input.value = '手动补充待办';
    groupInput.value = '插件';
    sr.getElementById('todo-add-btn').click();
    await new Promise(r => setTimeout(r, 20));

    assert.equal(actions[0].action, 'add');
    assert.equal(actions[0].title, '手动补充待办');
    assert.equal(actions[0].group, '插件');
    assert.equal(sr.getElementById('todo-count').textContent, '2');

    // Toggle first item done and clear completed
    const toggleBtn = sr.getElementById('todo-list').querySelector('button[data-todo-toggle="1"]');
    assert.ok(toggleBtn);
    toggleBtn.click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(sr.getElementById('todo-count').textContent, '1');
    assert.equal(sr.getElementById('todo-clear-done-btn').hidden, false);

    sr.getElementById('todo-clear-done-btn').click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(actions.at(-1).action, 'clearCompleted');
    assert.equal(sr.getElementById('todo-clear-done-btn').hidden, true);

    // Extract button refuses to overwrite an existing draft
    comp.editor.textContent = '我写了一半的草稿';
    sr.getElementById('todo-extract-btn').click();
    await new Promise(r => setTimeout(r, 30));
    assert.equal(comp.editor.textContent, '我写了一半的草稿');
    assert.equal(sentCount, 0);

    // Extract button sends cleanly with full installed CLI path when editor is empty
    comp.editor.textContent = '';
    sr.getElementById('todo-extract-btn').disabled = false;
    sr.getElementById('todo-extract-btn').click();
    await new Promise(r => setTimeout(r, 340));
    assert.match(comp.editor.textContent, /~\/\.gemini\/config\/plugins\/antigravity-pulse\/compat\/todo-cli\.py sync --source ai --json/);
    assert.equal(sentCount, 1);
  });
});

test('extract skips preceding voice-record/nested/stop buttons, polls for send-button, normalizes NBSP, supports zh-TW aria fallback, Enter submit, and error recovery', async () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  const emptySnap = { schema: 1, revision: 1, updatedAt: '2026-12-02T05:00:00.000Z', items: [], activeCount: 0, doneCount: 0, aiCount: 0, groups: [] };

  await withMockBrowser(() => createTestDom({ pathname: `/c/${convId}` }), async ({ win, doc, MiniElement, makeComposer }) => {
    const view = new MiniElement('div', { 'data-testid': 'conversation-view', 'data-cascade-id': convId });
    const comp = makeComposer();
    // Reproduce exact Antigravity 2.36.0 DOM: voice memo button + stop button + nested subagent box precede real send-button.
    const recordBtn = new MiniElement('button', {
      'aria-label': '录制语音备忘',
      'data-tooltip-id': 'input-send-button-record-tooltip',
    });
    recordBtn._rect = { left: 824, top: 658, width: 28, height: 28, right: 852, bottom: 686 };
    const stopBtn = new MiniElement('button', {
      'data-testid': 'send-button',
      'aria-label': '取消 (⌃C)',
    });
    stopBtn._rect = { left: 840, top: 658, width: 28, height: 28, right: 868, bottom: 686 };
    const nestedBox = new MiniElement('div', { 'data-testid': 'agent-input-box' });
    const nestedSendBtn = new MiniElement('button', { 'data-testid': 'send-button', 'aria-label': '发送消息' });
    nestedSendBtn._rect = { left: 700, top: 658, width: 28, height: 28, right: 728, bottom: 686 };
    nestedBox.append(nestedSendBtn);

    const realSendBtn = new MiniElement('button', {
      'data-testid': 'send-button',
      'aria-label': '发送消息',
      'data-tooltip-id': 'input-send-button-send-tooltip',
    });
    realSendBtn._rect = { left: 860, top: 658, width: 28, height: 28, right: 888, bottom: 686 };
    realSendBtn.disabled = true;

    comp.row.childNodes = [];
    comp.row.append(comp.branch, recordBtn, stopBtn, nestedBox, realSendBtn);

    let recordClicks = 0, stopClicks = 0, nestedClicks = 0, sendClicks = 0, pasteInserts = 0, beforeInputCalls = 0;
    recordBtn.addEventListener('click', () => { recordClicks++; });
    stopBtn.addEventListener('click', () => { stopClicks++; });
    nestedSendBtn.addEventListener('click', () => { nestedClicks++; });
    realSendBtn.addEventListener('click', () => {
      sendClicks++;
      comp.editor.textContent = '';
    });
    // Insert via ClipboardEvent('paste') with NBSP mutation to verify paste path + NBSP normalization
    // (must NOT trigger duplicate beforeinput paste) AND enable realSendBtn 140ms later so attempt >= 1 polling runs.
    comp.editor.addEventListener('paste', e => {
      pasteInserts++;
      const text = e.clipboardData?.getData('text/plain') || '';
      comp.editor.textContent += text.replace(/ /g, '\u00a0');
      setTimeout(() => { realSendBtn.disabled = false; }, 140);
    });
    comp.editor.addEventListener('beforeinput', () => { beforeInputCalls++; });

    view.append(comp.box);
    doc.body.append(view);

    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => ({ connection: 'live', groups: [], speed: null, todos: emptySnap }),
      todoAction: async () => emptySnap,
    };

    installWidget();
    await new Promise(r => setTimeout(r, 30));
    const sr = doc.getElementById('ag-pulse-status-bar').shadowRoot;
    sr.getElementById('todo-chip').click();

    const extractBtn = sr.getElementById('todo-extract-btn');
    extractBtn.click();
    await new Promise(r => setTimeout(r, 380));

    assert.equal(recordClicks, 0, 'Must never click the voice memo button matching send-button tooltip substring');
    assert.equal(stopClicks, 0, 'Must never click a cancel/stop button even if sharing send-button testid');
    assert.equal(nestedClicks, 0, 'Must never click a nested subagent input box send button');
    assert.equal(pasteInserts, 1, 'ClipboardEvent paste fallback should run once');
    assert.equal(beforeInputCalls, 0, 'NBSP-normalized text match must prevent duplicate beforeinput paste');
    assert.equal(sendClicks, 1, 'Must poll and click the real [data-testid="send-button"] once enabled');
    assert.equal(extractBtn.textContent, '已发给 AI 整理');

    // Test zh-TW host-i18n aria-label fallback ("發送消息") without data-testid
    realSendBtn.remove();
    const twSendBtn = new MiniElement('button', { 'aria-label': '發送消息' });
    twSendBtn._rect = { left: 860, top: 658, width: 28, height: 28, right: 888, bottom: 686 };
    let twClicks = 0;
    twSendBtn.addEventListener('click', () => { twClicks++; comp.editor.textContent = ''; });
    comp.row.append(twSendBtn);
    extractBtn.disabled = false;
    extractBtn.click();
    await new Promise(r => setTimeout(r, 240));
    assert.equal(twClicks, 1, 'Must match zh-TW translated aria-label "發送消息"');

    // Test Enter fallback submitting cleanly when no send button exists
    twSendBtn.remove();
    let enterSubmits = 0;
    const onEnter = e => {
      if (e.key === 'Enter') { enterSubmits++; comp.editor.textContent = ''; }
    };
    comp.editor.addEventListener('keydown', onEnter);
    extractBtn.disabled = false;
    extractBtn.click();
    await new Promise(r => setTimeout(r, 560));
    assert.equal(enterSubmits, 1);
    assert.equal(extractBtn.textContent, '已发给 AI 整理');

    // Test honest todoExtractFilled fallback when neither send button nor Enter clears the editor
    comp.editor._listeners.set('keydown', []);
    extractBtn.disabled = false;
    extractBtn.click();
    await new Promise(r => setTimeout(r, 560));
    assert.match(comp.editor.textContent, /todo-cli\.py/);
    assert.equal(extractBtn.textContent, '已填入输入框，请按回车发送');

    // Test exception recovery: throwing inside click must not leave extract button stuck disabled permanently
    comp.editor.textContent = '';
    const badSendBtn = new MiniElement('button', { 'data-testid': 'send-button', 'aria-label': '发送消息' });
    badSendBtn._rect = { left: 860, top: 658, width: 28, height: 28, right: 888, bottom: 686 };
    badSendBtn.click = () => { throw new Error('simulated click failure'); };
    comp.row.append(badSendBtn);
    extractBtn.disabled = false;
    extractBtn.click();
    await new Promise(r => setTimeout(r, 240));
    assert.equal(extractBtn.textContent, '未找到输入框');
  });
});

test('cold-start without composer and subagent aria-label button do not throw ReferenceError', async () => {
  await withMockBrowser(() => createTestDom({ pathname: '/' }), async ({ win, doc, MiniElement }) => {
    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => ({ connection: 'live', groups: [], speed: null }),
    };
    assert.doesNotThrow(() => installWidget());

    // Add a subagent-like input box with a non-send aria-label button
    const box = new MiniElement('div', { 'data-testid': 'agent-input-box' });
    const editor = new MiniElement('div', { role: 'textbox', contenteditable: 'true' });
    const row = new MiniElement('div');
    const otherBtn = new MiniElement('button', { 'aria-label': 'Attach file' });
    row.append(otherBtn);
    box.append(editor, row);
    doc.body.append(box);
    await new Promise(r => setTimeout(r, 30));
  });
});

test('user groups named all or __ai__ do not collide with built-in filters and stale poll does not roll back todos', async () => {
  const convId = '11111111-1111-1111-1111-111111111111';
  let metricsCalls = 0;
  const rev1Snap = {
    schema: 1,
    revision: 10,
    updatedAt: '2026-12-01T06:00:00.000Z',
    items: [
      { id: 'g0000001', title: '分组名冲突测试A', done: false, priority: 'normal', group: 'all', note: '', source: 'manual', conversationId: null, createdAt: '2026-12-01T06:00:00.000Z', updatedAt: '2026-12-01T06:00:00.000Z', completedAt: null },
      { id: 'g0000002', title: '分组名冲突测试B', done: false, priority: 'normal', group: '__ai__', note: '', source: 'manual', conversationId: null, createdAt: '2026-12-01T06:00:00.000Z', updatedAt: '2026-12-01T06:00:00.000Z', completedAt: null },
    ],
    activeCount: 2,
    doneCount: 0,
    aiCount: 0,
    groups: ['all', '__ai__'],
  };
  const rev2Snap = {
    ...rev1Snap,
    revision: 20,
    items: [
      ...rev1Snap.items,
      { id: 'g0000003', title: '新增项不应被旧轮询回滚', done: false, priority: 'high', group: 'all', note: '', source: 'manual', conversationId: null, createdAt: '2026-12-01T06:01:00.000Z', updatedAt: '2026-12-01T06:01:00.000Z', completedAt: null },
    ],
    activeCount: 3,
  };

  await withMockBrowser(() => createTestDom({ pathname: `/c/${convId}` }), async ({ win, doc, MiniElement, makeComposer }) => {
    const view = new MiniElement('div', { 'data-testid': 'conversation-view', 'data-cascade-id': convId });
    view.append(makeComposer().box);
    doc.body.append(view);

    win.agPulseHost = {
      getPreferences: async () => ({ language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }),
      setPreferences: async i => i,
      report: () => {},
      getMetrics: async () => {
        metricsCalls++;
        // Always return stale rev 10 even after mutation bumps to rev 20
        return { connection: 'live', groups: [], speed: null, preferences: { language: 'zh-CN', languageGuideDismissed: true, usageGuideDismissed: true, revision: 1 }, todos: rev1Snap };
      },
      todoAction: async () => rev2Snap,
    };

    installWidget();
    await new Promise(r => setTimeout(r, 30));

    const sr = doc.getElementById('ag-pulse-status-bar').shadowRoot;
    sr.getElementById('todo-chip').click();
    const pills = sr.getElementById('todo-group-bar').querySelectorAll('button');
    assert.deepEqual(pills.map(p => p.getAttribute('data-todo-group')), ['all', 'group:all', 'group:__ai__']);

    // Filter by user group "__ai__" must show only the manual item in group "__ai__"
    pills[2].click();
    const renderedTitles = sr.getElementById('todo-list').querySelectorAll('.todo-item-title').map(el => el.textContent);
    assert.deepEqual(renderedTitles, ['分组名冲突测试B']);

    // Perform an add action bumping revision to 20, then force a stale poll (rev 10)
    pills[0].click();
    sr.getElementById('todo-input').value = '新增项不应被旧轮询回滚';
    sr.getElementById('todo-add-btn').click();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(sr.getElementById('todo-count').textContent, '3');

    sr.getElementById('todo-refresh-btn').click();
    await new Promise(r => setTimeout(r, 40));
    assert.ok(metricsCalls >= 2);
    assert.equal(sr.getElementById('todo-count').textContent, '3', 'Stale getMetrics response must not roll back newer todo revision');
  });
});

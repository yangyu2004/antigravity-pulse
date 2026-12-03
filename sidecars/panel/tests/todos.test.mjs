import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TodoStore, localDateString, normalizeDueDate, diffCalendarDays } from '../../../compat/todos.mjs';
import { RuntimeUi } from '../../../compat/runtime-ui.mjs';

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ag-pulse-todos-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('TodoStore CRUD, priority ordering, grouping, and clearCompleted persist atomically', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  let clock = 1796100000000;
  const store = new TodoStore({ file, now: () => (clock += 1000) });

  const empty = await store.get();
  assert.equal(empty.activeCount, 0);
  assert.equal(empty.doneCount, 0);
  assert.deepEqual(empty.items, []);

  await store.apply({ action: 'add', title: '普通待办', group: '日常', priority: 'normal' });
  const addedHigh = await store.apply({ action: 'add', title: '紧急修复线上报错', group: '线上', priority: 'high', note: '先看日志' });
  await store.apply({ action: 'add', title: '低优调研', group: '日常', priority: 'low' });

  assert.equal(addedHigh.activeCount, 2);
  const snap = await store.get();
  assert.equal(snap.activeCount, 3);
  assert.deepEqual(snap.items.map(i => i.title), ['紧急修复线上报错', '普通待办', '低优调研']);
  assert.deepEqual(snap.groups, ['日常', '线上']);

  if (process.platform !== 'win32') {
    const st = await stat(file);
    assert.equal(st.mode & 0o777, 0o600);
  }

  const highId = snap.items[0].id;
  const toggled = await store.apply({ action: 'toggle', id: highId });
  assert.equal(toggled.activeCount, 2);
  assert.equal(toggled.doneCount, 1);
  assert.equal(toggled.items[toggled.items.length - 1].id, highId);
  assert.equal(toggled.items[toggled.items.length - 1].done, true);

  const edited = await store.apply({ action: 'update', id: toggled.items[0].id, title: '普通待办（已整理）', group: '发布', note: '补充说明' });
  assert.equal(edited.items[0].title, '普通待办（已整理）');
  assert.equal(edited.items[0].group, '发布');
  assert.equal(edited.items[0].note, '补充说明');

  const raised = await store.apply({ action: 'setPriority', id: edited.items[1].id, priority: 'high' });
  assert.equal(raised.items[0].title, '低优调研');
  assert.equal(raised.items[0].priority, 'high');

  const cleared = await store.apply({ action: 'clearCompleted' });
  assert.equal(cleared.doneCount, 0);
  assert.equal(cleared.items.length, 2);

  const afterDel = await store.apply({ action: 'delete', id: cleared.items[0].id });
  assert.equal(afterDel.items.length, 1);
});

test('TodoStore sync deduplicates active items by normalized title and marks completed', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  let clock = 1796100100000;
  const store = new TodoStore({ file, now: () => (clock += 1000) });

  const convId = '11111111-1111-1111-1111-111111111111';
  const first = await store.apply({
    action: 'sync',
    source: 'ai',
    conversationId: convId,
    items: [
      { title: '补全待办测试', group: '插件', priority: 'normal' },
      { title: '更新发布日志', group: '发布', priority: 'low' },
    ],
  });
  assert.equal(first.activeCount, 2);
  assert.equal(first.aiCount, 2);
  const unchangedUpdatedAt = first.items.find(i => i.title === '更新发布日志').updatedAt;

  // Second sync updates only the changed item (case/whitespace-insensitive dedupe)
  const second = await store.apply({
    action: 'sync',
    source: 'ai',
    items: [
      { title: '  补全待办测试  ', priority: 'high', note: '含并发用例' },
      { title: '更新发布日志' },
    ],
  });
  assert.equal(second.items.length, 2);
  const updatedItem = second.items.find(i => i.title === '补全待办测试');
  const untouchedItem = second.items.find(i => i.title === '更新发布日志');
  assert.equal(updatedItem.priority, 'high');
  assert.equal(updatedItem.note, '含并发用例');
  assert.equal(untouchedItem.updatedAt, unchangedUpdatedAt, 'Unchanged item must not have updatedAt bumped');

  // Third sync marks item completed
  const third = await store.apply({
    action: 'sync',
    source: 'ai',
    items: [{ title: '补全待办测试', done: true }],
  });
  assert.equal(third.activeCount, 1);
  assert.equal(third.doneCount, 1);
});

test('TodoStore hot-reloads external disk writes and serializes concurrent writes', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  const store = new TodoStore({ file });

  await Promise.all([
    store.apply({ action: 'add', title: '并发任务 1' }),
    store.apply({ action: 'add', title: '并发任务 2' }),
    store.apply({ action: 'add', title: '并发任务 3' }),
  ]);
  const afterConcurrent = await store.get();
  assert.equal(afterConcurrent.items.length, 3);

  // Simulate external AI CLI write directly to disk
  const disk = JSON.parse(await readFile(file, 'utf8'));
  disk.revision += 10;
  disk.items.unshift({
    id: 'ext12345',
    title: 'AI 外部整理写入',
    done: false,
    priority: 'high',
    group: 'AI',
    note: '',
    source: 'ai',
    conversationId: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
  });
  await writeFile(file, JSON.stringify(disk, null, 2) + '\n', 'utf8');

  const reloaded = await store.get();
  assert.equal(reloaded.items.length, 4);
  assert.equal(reloaded.items[0].title, 'AI 外部整理写入');
  assert.equal(reloaded.items[0].source, 'ai');
});

test('TodoStore validates input, handles corrupted files safely, and enforces ownership', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  let owned = true;
  const store = new TodoStore({ file, owns: () => owned });

  await assert.rejects(() => store.apply({ action: 'add', title: '   ' }), /required/i);
  await assert.rejects(() => store.apply({ action: 'unknown' }), /Unsupported/i);
  await assert.rejects(() => store.apply({ action: 'setPriority', id: 'nope', priority: 'urgent' }), /Invalid/i);

  owned = false;
  await assert.rejects(() => store.apply({ action: 'add', title: '被失权阻断' }), /ownership/i);

  owned = true;
  await writeFile(file, '{broken json', 'utf8');
  const degraded = await store.snapshot();
  assert.ok(degraded.error);
  assert.deepEqual(degraded.items, []);
});

test('RuntimeUi todos bridge enforces enabled gate and action whitelist', async t => {
  const dir = await makeTempDir(t);
  const store = new TodoStore({ file: join(dir, 'todos.json') });
  let enabled = true;
  let lastPayload = null;
  class FakeConn {
    constructor(opts) { this.opts = opts; this.closed = false; }
    async open() { return this; }
    async command(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Runtime.enable') this.opts.onEvent({ method: 'Runtime.executionContextCreated', params: { context: { id: 9, origin: 'https://127.0.0.1:5000', auxData: { isDefault: true, frameId: 'main' } } } });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
      if (method === 'Runtime.evaluate' && params.expression?.includes('__agPulseRuntimeBridge')) lastPayload = params.expression;
      if (method === 'Runtime.evaluate' && params.returnByValue) return { result: { value: { mounted: true, installed: true, bridge: true } } };
      return {};
    }
    close() { this.closed = true; }
  }
  let conn;
  const ui = new RuntimeUi({
    snapshot: async () => ({ connection: 'live', groups: [], speed: null, todos: await store.snapshot() }),
    todos: input => store.apply(input),
    source: 'widget',
    discover: async () => [{ type: 'page', url: 'https://127.0.0.1:5000/c/chat', webSocketDebuggerUrl: 'ws://127.0.0.1:9123/devtools/page/one' }],
    enabled: () => enabled,
    connect: (_, opts) => { conn = new FakeConn(opts); return conn; },
  });
  await ui.tick();
  const send = input => ui.event(conn, {
    method: 'Runtime.bindingCalled',
    params: { name: ui.binding, executionContextId: 9, payload: JSON.stringify({ id: 1, type: 'todos', input }) },
  });

  await send({ action: 'add', title: '桥接新增待办', priority: 'high' });
  assert.match(lastPayload, /桥接新增待办/);
  assert.equal((await store.get()).activeCount, 1);

  await send({ action: 'dropAllTables' });
  assert.match(lastPayload, /error/);

  await send({ action: 'sync', items: [{ title: 'bridge 禁用批量 sync' }] });
  assert.match(lastPayload, /Invalid todo action/);

  // Oversized payload resolves with error instead of silently hanging 15s
  lastPayload = null;
  await ui.event(conn, {
    method: 'Runtime.bindingCalled',
    params: { name: ui.binding, executionContextId: 9, payload: JSON.stringify({ id: 42, type: 'todos', input: { action: 'add', title: 'x'.repeat(5000) } }) },
  });
  assert.match(lastPayload, /42.*Payload too large/);

  enabled = false;
  await send({ action: 'add', title: '停用后不应写入' });
  assert.match(lastPayload, /Plugin disabled/);
  assert.equal((await store.get()).activeCount, 1);
  await ui.stop();
});

test('TodoStore supports shared blackboard coordinator, assignment, dispatch, status, reports, and legacy schema load', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  const coordId = '11111111-1111-1111-1111-111111111111';
  const workerId = '22222222-2222-2222-2222-222222222222';
  let clock = Date.parse('2026-12-02T07:00:00.000Z');
  const store = new TodoStore({ file, now: () => (clock += 1000) });

  // Seed legacy v0.9.12 file without coordinator/events/status/reports
  await writeFile(file, JSON.stringify({
    schema: 1,
    revision: 5,
    updatedAt: '2026-12-01T00:00:00.000Z',
    items: [{ id: 'leg00001', title: '旧版待办', done: false, priority: 'normal', group: '', note: '', source: 'manual', conversationId: null, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', completedAt: null }],
  }), 'utf8');

  let view = await store.get();
  assert.equal(view.items[0].status, 'todo');
  assert.equal(view.items[0].dueDate, null);
  assert.deepEqual(view.items[0].reports, []);
  assert.equal(view.coordinator.conversationId, null);
  assert.equal(view.statusCounts.todo, 1);

  // Set coordinator
  await assert.rejects(() => store.apply({ action: 'setCoordinator', conversationId: 'not-a-guid' }), /Invalid conversation ID/);
  view = await store.apply({ action: 'setCoordinator', conversationId: coordId, title: '反重力总控' });
  assert.equal(view.coordinator.conversationId, coordId);
  assert.equal(view.coordinator.title, '反重力总控');
  assert.equal(view.events[0].type, 'coordinator');

  // Assign + record dispatch
  view = await store.apply({ action: 'assign', id: 'leg00001', assigneeConversationId: workerId, assigneeTitle: '运维群对话' });
  assert.equal(view.items[0].assigneeConversationId, workerId);
  assert.equal(view.assignedCount, 1);

  view = await store.apply({ action: 'recordDispatch', id: 'leg00001', assigneeConversationId: workerId, assigneeTitle: '运维群对话', message: '请核查外链' });
  assert.equal(view.items[0].status, 'in_progress');
  assert.equal(view.items[0].dispatchCount, 1);
  assert.ok(view.items[0].dispatchedAt);
  assert.equal(view.statusCounts.in_progress, 1);

  // Report progress -> review -> done
  await assert.rejects(() => store.apply({ action: 'report', id: 'leg00001', message: '   ' }), /Report message is required/);
  view = await store.apply({ action: 'report', id: 'leg00001', status: 'review', message: '已修复待总控验收', author: '运维群对话', conversationId: workerId });
  assert.equal(view.items[0].status, 'review');
  assert.equal(view.items[0].done, false);
  assert.equal(view.items[0].reports.length, 1);

  view = await store.apply({ action: 'setStatus', id: 'leg00001', status: 'done', message: '验收通过' });
  assert.equal(view.items[0].done, true);
  assert.equal(view.items[0].status, 'done');
  assert.ok(view.items[0].completedAt);
  assert.equal(view.statusCounts.done, 1);

  // Toggle back open restores in_progress since item was previously dispatched
  view = await store.apply({ action: 'toggle', id: 'leg00001' });
  assert.equal(view.items[0].done, false);
  assert.equal(view.items[0].status, 'in_progress');

  // Reassigning / re-dispatching to a different conversation without title must NOT retain previous conversation's title
  const workerB = '33333333-3333-3333-3333-333333333333';
  view = await store.apply({ action: 'recordDispatch', id: 'leg00001', assigneeConversationId: workerB, assigneeTitle: '' });
  assert.equal(view.items[0].assigneeConversationId, workerB);
  assert.equal(view.items[0].assigneeTitle, '');

  // Invalid non-empty assigneeConversationId on add must reject
  await assert.rejects(() => store.apply({ action: 'add', title: '非法指派', assigneeConversationId: 'not-a-guid' }), /Invalid conversation ID/);
});

test('TodoStore dueDate scheduling, overdue counts, midnight rollover cache invalidation, and rescheduleOverdue', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  // Use local noon on 2026-12-03 so localDateString is guaranteed 2026-12-03 in every timezone
  let clock = new Date(2026, 11, 3, 12, 0, 0).getTime();
  const store = new TodoStore({ file, now: () => clock });

  assert.equal(localDateString(clock), '2026-12-03');
  assert.equal(normalizeDueDate('today', clock), '2026-12-03');
  assert.equal(normalizeDueDate('tomorrow', clock), '2026-12-04');
  assert.equal(normalizeDueDate('+3d', clock), '2026-12-06');
  assert.equal(normalizeDueDate('none', clock), null);
  assert.equal(normalizeDueDate('clear', clock), null);
  assert.equal(normalizeDueDate('2026-02-30', clock), undefined);
  assert.equal(normalizeDueDate('not-a-date', clock), undefined);
  assert.equal(diffCalendarDays('2026-12-01', '2026-12-03'), 2);
  assert.equal(diffCalendarDays('2026-02-30', '2026-12-03'), null);

  // Add overdue, today, future, and unscheduled items
  let view = await store.apply({ action: 'add', title: '两天前遗留', dueDate: '2026-12-01', priority: 'high' });
  const idOld1 = view.items[0].id;
  clock += 1000;
  view = await store.apply({ action: 'add', title: '昨天遗留', dueDate: '2026-12-02' });
  const idOld2 = view.items.find(i => i.title === '昨天遗留').id;
  clock += 1000;
  view = await store.apply({ action: 'add', title: '今天要完成', dueDate: 'today' });
  const idToday = view.items.find(i => i.title === '今天要完成').id;
  clock += 1000;
  view = await store.apply({ action: 'add', title: '明天排期', dueDate: 'tomorrow' });
  clock += 1000;
  view = await store.apply({ action: 'add', title: '未排期任务' });
  const idUnsched = view.items.find(i => i.title === '未排期任务').id;

  assert.equal(view.today, '2026-12-03');
  assert.equal(view.overdueCount, 2);
  assert.equal(view.todayActiveCount, 1);
  assert.equal(view.todayDoneCount, 0);
  assert.equal(view.unscheduledCount, 1);
  assert.equal(view.items.find(i => i.id === idToday).dueDate, '2026-12-03');
  assert.equal(view.items.find(i => i.id === idUnsched).dueDate, null);

  // Reject invalid due date
  await assert.rejects(() => store.apply({ action: 'add', title: '坏日期', dueDate: '2026-02-30' }), /Invalid due date/);
  await assert.rejects(() => store.apply({ action: 'setDueDate', id: idUnsched, dueDate: '2026-13-01' }), /Invalid due date/);

  // Complete today's item -> todayDoneCount increments
  clock += 1000;
  view = await store.apply({ action: 'toggle', id: idToday });
  assert.equal(view.todayActiveCount, 0);
  assert.equal(view.todayDoneCount, 1);

  // Midnight rollover without modifying disk: cache MUST recompute today & overdue counts
  clock = new Date(2026, 11, 4, 0, 5, 0).getTime();
  view = await store.get();
  assert.equal(view.today, '2026-12-04');
  assert.equal(view.overdueCount, 2); // idToday is done so NOT overdue!
  assert.equal(view.todayActiveCount, 1); // '明天排期' (2026-12-04) is now today!

  // setDueDate & update dueDate
  view = await store.apply({ action: 'setDueDate', id: idUnsched, dueDate: '2026-12-05' });
  assert.equal(view.items.find(i => i.id === idUnsched).dueDate, '2026-12-05');
  assert.equal(view.unscheduledCount, 0);
  view = await store.apply({ action: 'update', id: idUnsched, dueDate: null });
  assert.equal(view.items.find(i => i.id === idUnsched).dueDate, null);
  assert.equal(view.unscheduledCount, 1);

  // sync updates dueDate when provided, preserves when omitted or empty/null, clears on explicit 'none'
  view = await store.apply({
    action: 'sync',
    items: [
      { title: '未排期任务', dueDate: 'today' },
      { title: '昨天遗留', note: '补充备注', dueDate: '' }, // empty string -> must preserve 2026-12-02
      { title: '同步带日期', dueDate: '+2d' },
    ],
  });
  assert.equal(view.items.find(i => i.id === idUnsched).dueDate, '2026-12-04');
  assert.equal(view.items.find(i => i.id === idOld2).dueDate, '2026-12-02');
  assert.equal(view.items.find(i => i.title === '同步带日期').dueDate, '2026-12-06');
  view = await store.apply({
    action: 'sync',
    items: [{ title: '同步带日期', dueDate: 'none' }],
  });
  assert.equal(view.items.find(i => i.title === '同步带日期').dueDate, null);

  // rescheduleOverdue with subset ids moves only requested overdue item
  view = await store.apply({ action: 'rescheduleOverdue', targetDate: 'today', ids: [idOld1] });
  assert.equal(view.items.find(i => i.id === idOld1).dueDate, '2026-12-04');
  assert.equal(view.items.find(i => i.id === idOld2).dueDate, '2026-12-02');
  assert.equal(view.overdueCount, 1);

  // rescheduleOverdue without ids moves all remaining overdue items to today
  view = await store.apply({ action: 'rescheduleOverdue' });
  assert.equal(view.items.find(i => i.id === idOld2).dueDate, '2026-12-04');
  assert.equal(view.overdueCount, 0);
});

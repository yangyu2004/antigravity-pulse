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

test('TodoStore separates active vs done groups, evicts oldest done items past 300, and supports selective clearCompleted', async t => {
  const dir = await makeTempDir(t);
  const file = join(dir, 'todos.json');
  let clock = new Date(2026, 11, 10, 12, 0, 0).getTime();
  const store = new TodoStore({ file, now: () => clock });

  // Active group vs completed-only ("zombie") group
  await store.apply({ action: 'add', title: '活跃任务', group: '神笔运维' });
  const addedDone = await store.apply({ action: 'add', title: '历史已完成', group: '历史遗留核对' });
  const doneId = addedDone.items.find(i => i.title === '历史已完成').id;
  let view = await store.apply({ action: 'toggle', id: doneId });
  assert.deepEqual(view.groups, ['神笔运维'], 'Completed-only groups must not clutter active group pills');
  assert.deepEqual(view.doneGroups, ['历史遗留核对']);
  assert.deepEqual(view.allGroups, ['神笔运维', '历史遗留核对']);

  // Seed 120 done items (older timestamps) + 180 active items = 300 total items
  const seeded = [];
  for (let i = 0; i < 120; i++) {
    const ts = new Date(2026, 11, 1, 0, 0, i).toISOString();
    seeded.push({
      id: `done${String(i).padStart(4, '0')}`,
      title: `已完成 ${i}`,
      done: true,
      status: 'done',
      priority: 'normal',
      group: '归档组',
      note: '',
      dueDate: '2026-12-01',
      source: 'manual',
      createdAt: ts,
      updatedAt: ts,
      completedAt: ts,
    });
  }
  for (let i = 0; i < 180; i++) {
    const ts = new Date(2026, 11, 10, 8, 0, i % 60).toISOString();
    seeded.push({
      id: `actv${String(i).padStart(4, '0')}`,
      title: `活跃 ${i}`,
      done: false,
      status: 'todo',
      priority: 'normal',
      group: '活跃组',
      note: '',
      dueDate: '2026-12-10',
      source: 'manual',
      createdAt: ts,
      updatedAt: ts,
      completedAt: null,
    });
  }
  await writeFile(file, JSON.stringify({ schema: 1, revision: 10, updatedAt: new Date(clock).toISOString(), items: seeded }), 'utf8');

  // Adding a 301st item must evict the oldest done item (done0000) rather than failing
  view = await store.apply({ action: 'add', title: '第 181 条活跃任务', group: '活跃组' });
  assert.equal(view.items.length, 300);
  assert.equal(view.activeCount, 181);
  assert.equal(view.doneCount, 119);
  assert.equal(view.items.some(i => i.id === 'done0000'), false, 'Oldest completed item must be evicted first');
  assert.equal(view.items.some(i => i.id === 'done0001'), true);

  //Selective clearCompleted with keepDays: add a recently completed item today, clear items older than 3 days
  const recentAdd = await store.apply({ action: 'add', title: '今天刚完成', group: '今日组' });
  const recentId = recentAdd.items.find(i => i.title === '今天刚完成').id;
  await store.apply({ action: 'toggle', id: recentId });
  view = await store.apply({ action: 'clearCompleted', keepDays: 3 });
  assert.equal(view.doneCount, 1, 'Only today completed item survives keepDays=3');
  assert.equal(view.items.some(i => i.id === recentId), true);

  // Enforcing MAX_ACTIVE_ITEMS = 200 when active tasks hit 200
  for (let i = view.activeCount; i < 200; i++) {
    await store.apply({ action: 'add', title: `补满活跃 ${i}` });
  }
  await assert.rejects(() => store.apply({ action: 'add', title: '超出200活跃上限' }), /Todo list is full/);
});

test('RuntimeUi passes todosRevision and todosToday through validatedInput for delta-polling', async () => {
  let receivedInput = null;
  let lastPayload = null;
  class FakeConn {
    constructor(opts) { this.opts = opts; }
    async open() { return this; }
    async command(method, params = {}) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Runtime.enable') this.opts.onEvent({ method: 'Runtime.executionContextCreated', params: { context: { id: 7, origin: 'https://127.0.0.1:5000', auxData: { isDefault: true, frameId: 'main' } } } });
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
      if (method === 'Runtime.evaluate' && params.expression?.includes('__agPulseRuntimeBridge')) lastPayload = params.expression;
      return {};
    }
    close() {}
  }
  let conn;
  const ui = new RuntimeUi({
    snapshot: async input => { receivedInput = input; return { connection: 'live', groups: [], speed: null, todosUnchanged: input.todosRevision === 42 && input.todosToday === '2026-12-10' }; },
    source: 'widget',
    discover: async () => [{ type: 'page', url: 'https://127.0.0.1:5000/c/chat', webSocketDebuggerUrl: 'ws://127.0.0.1:9123/devtools/page/one' }],
    enabled: async () => true,
    connect: (_, opts) => { conn = new FakeConn(opts); return conn; },
  });
  await ui.tick();
  await ui.event(conn, {
    method: 'Runtime.bindingCalled',
    params: {
      name: ui.binding,
      executionContextId: 7,
      payload: JSON.stringify({ id: 5, type: 'metrics', input: { todosRevision: 42, todosToday: '2026-12-10', bogusField: 'dropped' } }),
    },
  });
  assert.equal(receivedInput.todosRevision, 42);
  assert.equal(receivedInput.todosToday, '2026-12-10');
  assert.equal(Object.hasOwn(receivedInput, 'bogusField'), false);
  assert.match(lastPayload, /"todosUnchanged":true/);
  await ui.stop();
});

test('reopening never evicts archived items or exceeds the active limit', async t => {
  const file = join(await makeTempDir(t), 'todos.json');
  const store = new TodoStore({ file });
  const items = Array.from({ length: 300 }, (_, i) => ({ id: 'task' + i, title: 'Item ' + i, done: i >= 199 }));
  await writeFile(file, JSON.stringify({ schema: 1, items }));
  const reopened = await store.apply({ action: 'toggle', id: 'task199', done: false });
  assert.equal(reopened.items.length, 300);
  assert.equal(reopened.activeCount, 200);
  for (const action of ['toggle', 'update', 'setStatus', 'assign', 'report']) {
    await assert.rejects(store.apply({ action, id: 'task200', status: 'todo', done: false, message: 'resume' }), /Todo list is full/);
  }
  assert.equal((await store.get()).revision, reopened.revision);
});

test('TodoStore enforces autonomy tiers, verifyCmd completion gate, redacted recordVerify, autoReadyCount, and accept', async t => {
  const file = join(await makeTempDir(t), 'todos.json');
  const store = new TodoStore({ file });

  await assert.rejects(() => store.apply({ action: 'add', title: '非法分级', tier: 'super-auto' }), /Invalid todo tier/);
  await assert.rejects(() => store.apply({ action: 'add', title: '非法重试', maxRetries: 99 }), /Invalid max retries/);
  await assert.rejects(() => store.apply({ action: 'add', title: '无门禁直接完成', tier: 'verify', status: 'done' }), /Verification command is required/);

  let view = await store.apply({ action: 'add', title: '自主巡检', tier: 'auto', priority: 'high' });
  const autoId = view.items[0].id;
  view = await store.apply({ action: 'add', title: '需验真任务', tier: 'verify' });
  const verifyNoCmdId = view.items.find(i => i.title === '需验真任务').id;
  view = await store.apply({ action: 'add', title: '带门禁验真任务', tier: 'verify', verifyCmd: 'pytest -q', maxRetries: 3 });
  const verifyArmedId = view.items.find(i => i.title === '带门禁验真任务').id;
  view = await store.apply({ action: 'add', title: '人工拍板发布', tier: 'human' });
  const humanId = view.items.find(i => i.title === '人工拍板发布').id;

  // autoReadyCount counts unassigned 'todo' items with tier === 'auto' or (tier === 'verify' && verifyCmd)
  assert.equal(view.autoReadyCount, 2);
  assert.equal(autoId.length, 8);
  assert.equal(humanId.length, 8);

  // Verify-tier without verifyCmd cannot be toggled, setStatus, reported, assigned, or synced to done
  await assert.rejects(() => store.apply({ action: 'toggle', id: verifyNoCmdId }), /Verification command is required/);
  await assert.rejects(() => store.apply({ action: 'setStatus', id: verifyNoCmdId, status: 'done' }), /Verification command is required/);
  await assert.rejects(() => store.apply({ action: 'report', id: verifyNoCmdId, status: 'done', message: 'bypass' }), /Verification command is required/);
  await assert.rejects(() => store.apply({ action: 'assign', id: verifyNoCmdId, assigneeConversationId: '11111111-1111-1111-1111-111111111111', status: 'done' }), /Verification command is required/);
  await assert.rejects(() => store.apply({ action: 'sync', items: [{ title: '需验真任务', done: true }] }), /Verification command is required/);

  // recordVerify scrubs CJK-adjacent secrets, JSON quoted tokens, and .env quoted secrets
  const fakeKey = ['sk', 'proj', 'SecretTokenValue1234567890'].join('-');
  const fakeJsonKey = 'tok' + 'en';
  const fakeJsonVal = ['superSecret', 'JsonVal123'].join('');
  const fakeEnvKey = ['API', 'KEY'].join('_');
  const fakeEnvVal = ['quotedEnv', 'Val999'].join('');
  view = await store.apply({
    action: 'recordVerify',
    id: verifyArmedId,
    ok: false,
    exitCode: 1,
    retryCount: 2,
    summary: `连接失败：密钥${fakeKey} JSON {"${fakeJsonKey}": "${fakeJsonVal}"} ${fakeEnvKey}="${fakeEnvVal}"`,
  });
  let armed = view.items.find(i => i.id === verifyArmedId);
  assert.equal(armed.lastVerify.ok, false);
  assert.equal(armed.retryCount, 2);
  assert.doesNotMatch(armed.lastVerify.summary, /SecretTokenValue/);
  assert.doesNotMatch(armed.lastVerify.summary, /superSecret/);
  assert.doesNotMatch(armed.lastVerify.summary, /quotedEnv/);
  assert.match(armed.lastVerify.summary, /\[REDACTED\]/);

  // Editing verifyCmd resets retryCount and lastVerify
  view = await store.apply({ action: 'update', id: verifyArmedId, verifyCmd: 'pytest tests/ -q' });
  armed = view.items.find(i => i.id === verifyArmedId);
  assert.equal(armed.retryCount, 0);
  assert.equal(armed.lastVerify, null);

  // accept marks review item done and resets retryCount
  await store.apply({ action: 'setStatus', id: humanId, status: 'review', message: '待总控确认' });
  view = await store.apply({ action: 'accept', id: humanId, message: '确认发布' });
  const accepted = view.items.find(i => i.id === humanId);
  assert.equal(accepted.done, true);
  assert.equal(accepted.status, 'done');
  assert.equal(view.events[0].type, 'accept');

  // Logical delete -> trash -> restore preserves all reports & metadata; purge & emptyTrash clean up permanently
  await store.apply({ action: 'report', id: autoId, status: 'blocked', message: '保留7条历史汇报测试' });
  view = await store.apply({ action: 'delete', id: autoId });
  assert.equal(view.items.some(i => i.id === autoId), false);
  assert.equal(view.trashCount, 1);
  assert.equal(view.trash[0].id, autoId);
  assert.equal(view.trash[0].reports[0].message, '保留7条历史汇报测试');
  assert.ok(view.trash[0].deletedAt);

  view = await store.apply({ action: 'restore', id: autoId });
  assert.equal(view.trashCount, 0);
  const restored = view.items.find(i => i.id === autoId);
  assert.ok(restored);
  assert.equal(restored.deletedAt, undefined);
  assert.equal(restored.status, 'blocked');
  assert.equal(restored.reports[0].message, '保留7条历史汇报测试');

  await store.apply({ action: 'delete', id: autoId });
  await store.apply({ action: 'delete', id: verifyNoCmdId });
  assert.equal((await store.get()).trashCount, 2);
  view = await store.apply({ action: 'purge', id: autoId });
  assert.equal(view.trashCount, 1);
  view = await store.apply({ action: 'emptyTrash' });
  assert.equal(view.trashCount, 0);
});

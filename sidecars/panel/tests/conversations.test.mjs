import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TodoStore } from '../../../compat/todos.mjs';
import { ConversationBroker, buildDispatchBrief, buildCoordinatorDigest, safeBoardErrorMessage } from '../conversations.mjs';

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ag-pulse-board-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('ConversationBroker dispatches to existing or new conversations, reports back to coordinator, and sends digests', async t => {
  const dir = await makeTempDir(t);
  const store = new TodoStore({ file: join(dir, 'todos.json') });
  const coordId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const workerId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const spawnedId = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

  const rpcCalls = [];
  const sentMessages = [];
  const broker = new ConversationBroker({
    env: {},
    rpc: async (method, body) => {
      rpcCalls.push({ method, body });
      if (method === 'ListConversations') {
        return {
          conversations: [
            { id: coordId, annotations: { title: '总控对话', pinned: true }, state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-02T07:00:00Z' }, metadata: { projectId: 'p1' } },
            { id: workerId, annotations: { title: '运维群对话' }, state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-02T07:01:00Z' }, metadata: { projectId: 'p2' } },
          ],
        };
      }
      if (method === 'GetConversation') {
        return { id: body.conversationId, annotations: { title: '运维群对话' }, state: { runState: 'RUN_STATE_IDLE' }, metadata: { projectId: 'p2' } };
      }
      if (method === 'CreateConversation') {
        return { conversation: { id: spawnedId, annotations: { title: body.title }, state: { runState: 'RUN_STATE_RUNNING' }, metadata: { projectId: body.projectId || '' } } };
      }
      return {};
    },
    execAgentApi: async (args, opts) => {
      sentMessages.push({ args, opts });
    },
  });

  await store.apply({ action: 'setCoordinator', conversationId: coordId, title: '总控对话' });
  const added = await store.apply({ action: 'add', title: '同步推稿机 PR66', priority: 'high', group: '运维', note: '完成后回群' });
  const todoId = added.items[0].id;

  // Dispatch to existing conversation
  const dispatched = await broker.dispatchTodo({
    todoStore: store,
    input: { todoId, targetConversationId: workerId, instruction: '先跑两次预检', fromConversationId: coordId },
  });
  assert.equal(dispatched.ok, true);
  assert.equal(dispatched.conversationId, workerId);
  assert.equal(dispatched.conversationTitle, '运维群对话');
  assert.equal(dispatched.todos.items[0].status, 'in_progress');
  assert.equal(dispatched.todos.items[0].dispatchCount, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].args[0], 'send-message');
  assert.ok(sentMessages[0].args.includes('--'));
  assert.ok(sentMessages[0].args.includes(workerId));
  const brief = sentMessages[0].args.at(-1);
  assert.match(brief, new RegExp(`report ${todoId} --status done`));
  assert.match(brief, /先跑两次预检/);

  // Dispatch spawning a new dedicated conversation
  const added2 = await store.apply({ action: 'add', title: '核对 1 号机外链权限', priority: 'normal' });
  const todoId2 = added2.items.find(i => i.title === '核对 1 号机外链权限').id;
  const spawned = await broker.dispatchTodo({
    todoStore: store,
    input: { todoId: todoId2, newTitle: '专项：1号机外链巡检', model: 'pro', instruction: '仅只读核查' },
  });
  assert.equal(spawned.conversationId, spawnedId);
  assert.equal(spawned.conversationTitle, '专项：1号机外链巡检');
  const createCall = rpcCalls.find(c => c.method === 'CreateConversation');
  assert.equal(createCall.body.title, '专项：1号机外链巡检');
  assert.equal(createCall.body.model, 'pro');

  // Worker report back notifies coordinator AND auto-resolves coordinator projectId ('p1')
  const rep = await broker.reportTodo({
    todoStore: store,
    input: { todoId, status: 'done', message: '两次预检全部通过', conversationId: workerId, author: '运维群对话', notifyCoordinator: true },
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.notified, true);
  assert.equal(sentMessages.length, 2);
  assert.ok(sentMessages[1].args.includes(coordId));
  assert.equal(sentMessages[1].opts.projectId, 'p2');
  assert.match(sentMessages[1].args.at(-1), /两次预检全部通过/);

  // Digest to coordinator
  const digestRes = await broker.sendDigestToCoordinator({ todoStore: store, input: { language: 'zh-CN' } });
  assert.equal(digestRes.ok, true);
  assert.equal(sentMessages.length, 3);
  assert.match(sentMessages[2].args.at(-1), /核对 1 号机外链权限/);
});

test('ConversationBroker sanitizes errors and degrades cleanly when LS is unavailable', async t => {
  const dir = await makeTempDir(t);
  const store = new TodoStore({ file: join(dir, 'todos.json') });
  const broker = new ConversationBroker({ env: {} });

  const list = await broker.listConversations();
  assert.equal(list.available, false);
  assert.deepEqual(list.conversations, []);

  await assert.rejects(() => broker.sendDigestToCoordinator({ todoStore: store }), /Coordinator conversation is not set/);
  // P0: sendMessage must enforce loopback-only LS endpoint even if ANTIGRAVITY_AGENTAPI_EXE is set
  const remoteBroker = new ConversationBroker({
    env: { ANTIGRAVITY_LS_ADDRESS: 'evil.example:8080', ANTIGRAVITY_CSRF_TOKEN: 'secret', ANTIGRAVITY_AGENTAPI_EXE: '/bin/echo' },
  });
  await assert.rejects(
    () => remoteBroker.sendMessage({ conversationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', message: 'hello' }),
    /Antigravity conversation API unavailable/
  );
  // Reject specifying both targetConversationId and newTitle
  const added = await store.apply({ action: 'add', title: '互斥校验' });
  await assert.rejects(
    () => broker.dispatchTodo({ todoStore: store, input: { todoId: added.items[0].id, targetConversationId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', newTitle: 'both' } }),
    /only one/i
  );
  assert.equal(safeBoardErrorMessage(new Error('/Users/secret/path failed')), 'Blackboard action failed');
  assert.equal(safeBoardErrorMessage(new Error('Coordinator conversation is not set')), 'Coordinator conversation is not set');

  const briefEn = buildDispatchBrief({ item: { id: 'abc12345', title: 'Verify backup', priority: 'high', group: 'ops', note: 'Check CRC', dueDate: '2026-12-01' }, language: 'en', today: '2026-12-03' });
  assert.match(briefEn, /\[Blackboard Dispatch\]\[abc12345\] Verify backup/);
  assert.match(briefEn, /Due: 2026-12-01 \(OVERDUE by 2d\)/);
  const briefZh = buildDispatchBrief({ item: { id: 'abc12345', title: '核查备份', priority: 'high', dueDate: '2026-12-01' }, language: 'zh-CN', today: '2026-12-03' });
  assert.match(briefZh, /计划日期：2026-12-01（⚠️ 已延期 2 天）/);

  const digestEn = buildCoordinatorDigest({
    todos: {
      today: '2026-12-03',
      items: [
        { id: 'future01', title: 'Future item', status: 'todo', priority: 'high', done: false, dueDate: '2026-12-05' },
        { id: 'abc12345', title: 'Verify backup', status: 'todo', priority: 'normal', done: false, dueDate: '2026-12-01' },
      ],
      statusCounts: { todo: 2 },
    },
    language: 'en',
  });
  assert.match(digestEn, /\[Blackboard Digest · 2026-12-03\] Open: 2 · OVERDUE 1/);
  // Overdue item must be listed BEFORE future item
  assert.ok(digestEn.indexOf('[OVERDUE 2d · 2026-12-01]') < digestEn.indexOf('Future item'));

  const digestZh = buildCoordinatorDigest({
    todos: {
      today: '2026-12-03',
      items: [
        { id: 'today001', title: '今日巡检', status: 'todo', priority: 'high', done: false, dueDate: '2026-12-03' },
        { id: 'old00001', title: '昨日遗留', status: 'todo', priority: 'low', done: false, dueDate: '2026-12-02' },
      ],
      statusCounts: { todo: 2 },
    },
    language: 'zh-CN',
  });
  assert.match(digestZh, /⚠️ 已延期 1 项/);
  assert.ok(digestZh.indexOf('[⚠️延期1天 · 2026-12-02]') < digestZh.indexOf('[今天] [today001]'));
});

test('a stale dispatch cannot send after reassignment during conversation lookup', async t => {
  const store = new TodoStore({ file: join(await makeTempDir(t), 'todos.json') });
  const target = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const [item] = (await store.apply({ action: 'add', title: 'Dispatch', assigneeConversationId: target })).items;
  let sent = 0;
  const broker = new ConversationBroker({
    rpc: async method => {
      if (method === 'GetConversation') await store.apply({ action: 'assign', id: item.id, assigneeConversationId: other });
      return {};
    },
    execAgentApi: async () => { sent++; },
  });
  const input = { todoId: item.id, targetConversationId: target, expectedAssignee: target, expectedUpdatedAt: item.updatedAt };
  await assert.rejects(broker.dispatchTodo({ todoStore: store, input }), /Todo changed/);
  await assert.rejects(broker.dispatchTodo({ todoStore: store, input: { ...input, targetConversationId: '', newTitle: 'New' } }), /Todo changed/);
  assert.equal(sent, 0);
});

for (const spawn of [false, true]) test((spawn ? 'new' : 'existing') + ' conversation dispatch preserves same-ms completion and reassignment', async t => {
  const now = Date.now();
  const file = join(await makeTempDir(t), 'todos.json');
  const store = new TodoStore({ file, now: () => now });
  const other = new TodoStore({ file, now: () => now });
  const target = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const replacement = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  const [item] = (await store.apply({ action: 'add', title: 'Dispatch', assigneeConversationId: spawn ? null : target })).items;
  const onDelivery = async () => {
    await other.apply({ action: 'report', id: item.id, status: 'done', message: 'Completed' });
    await other.apply({ action: 'assign', id: item.id, assigneeConversationId: replacement });
  };
  const broker = new ConversationBroker({
    rpc: async (method, body) => {
      if (method !== 'CreateConversation') return {};
      assert.ok(body.prompt[0].text.includes(item.id));
      await onDelivery();
      return { conversation: { id: target, annotations: { title: body.title } } };
    },
    execAgentApi: spawn ? () => assert.fail('CreateConversation already sent the prompt') : onDelivery,
  });
  const destination = spawn ? { newTitle: 'New' } : { targetConversationId: target };
  const result = await broker.dispatchTodo({ todoStore: store, input: { todoId: item.id, ...destination } });
  const [live] = (await other.get()).items;
  assert.equal(live.status, 'done');
  assert.ok(live.done && live.completedAt);
  assert.equal(live.assigneeConversationId, replacement);
  assert.equal(result.todos.events[0].toConversationId, target);
  assert.equal(result.todos.events[0].status, 'done');
  assert.equal(live.dispatchCount, 1);
});

test('ConversationBroker inherits coordinator projectId on spawn, batch-dispatches autonomous tasks, and archives worker on acceptTodo', async t => {
  const store = new TodoStore({ file: join(await makeTempDir(t), 'todos.json') });
  const coordId = '11111111-1111-1111-1111-111111111111';
  let spawnSeq = 0;
  const createdCalls = [];
  const updateCalls = [];

  const broker = new ConversationBroker({
    rpc: async (method, body) => {
      if (method === 'GetConversation') {
        if (body.conversationId === coordId) {
          return { id: coordId, annotations: { title: '20261228【总控】' }, state: { runState: 'RUN_STATE_IDLE' }, metadata: { projectId: 'proj-zongguan-01' } };
        }
        return { id: body.conversationId, annotations: { title: 'Worker' }, state: { runState: 'RUN_STATE_IDLE' }, metadata: { projectId: 'proj-zongguan-01' } };
      }
      if (method === 'CreateConversation') {
        createdCalls.push(body);
        spawnSeq++;
        const id = `${String(spawnSeq).repeat(8)}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`;
        return { conversation: { id, annotations: { title: body.title }, state: { runState: 'RUN_STATE_RUNNING' }, metadata: { projectId: body.projectId || '' } } };
      }
      if (method === 'UpdateConversation') {
        updateCalls.push(body);
        return { id: body.conversationId, annotations: body.annotations };
      }
      if (method === 'ListConversations') return { conversations: [] };
      return {};
    },
    execAgentApi: async () => {},
  });

  await store.apply({ action: 'setCoordinator', conversationId: coordId, title: '20261228【总控】' });
  await store.apply({ action: 'add', title: '自主任务A', tier: 'auto' });
  await store.apply({ action: 'add', title: '验真任务B', tier: 'verify', verifyCmd: 'npm test' });
  await store.apply({ action: 'add', title: '无门禁验真不自动派', tier: 'verify' });
  await store.apply({ action: 'add', title: '人工拍板不自动派', tier: 'human' });
  await store.apply({ action: 'add', title: '常规任务不自动派' });

  const batchOut = await broker.dispatchAutonomousBatch({ todoStore: store, input: { language: 'zh-CN' } });
  assert.equal(batchOut.dispatchedCount, 2);
  assert.equal(createdCalls.length, 2);
  // Both spawned workers MUST inherit coordinator's projectId so --notify-coordinator never hits PermissionDenied!
  assert.equal(createdCalls[0].projectId, 'proj-zongguan-01');
  assert.equal(createdCalls[1].projectId, 'proj-zongguan-01');
  assert.ok(createdCalls.some(c => c.prompt[0].text.includes('自动验真门禁：npm test')));

  // Accept & archive worker conversation (must call UpdateConversation with annotations.archived = true)
  const dispatchedTodoId = batchOut.dispatched[0].todoId;
  const workerConvId = batchOut.dispatched[0].conversationId;
  const accepted = await broker.acceptTodo({
    todoStore: store,
    input: { todoId: dispatchedTodoId, archive: true, message: '验收归档' },
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.archived, true);
  assert.equal(updateCalls.length, 1);
  assert.deepEqual(updateCalls[0], { conversationId: workerConvId, annotations: { archived: true } });

  // Safety: never archive coordinator conversation if coordinator was self-assigned
  const selfAdd = await store.apply({ action: 'add', title: '总控自办', assigneeConversationId: coordId });
  const selfId = selfAdd.items.find(i => i.title === '总控自办').id;
  const selfAccept = await broker.acceptTodo({ todoStore: store, input: { todoId: selfId, archive: true } });
  assert.equal(selfAccept.archived, false);
  assert.equal(updateCalls.length, 1);
});

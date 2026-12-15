import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TitleRenamer } from '../title-renamer.mjs';

const ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const RAW = '你看看 MacMini 上的claude号池啥情况：❯ ⚫ 号池出口隧道断开：经 socks5h://127.0.0.1:10808 访问 https://api.anthropic.com/ 失败（curl rc=7 http=000），号池请求会超时';

async function setup(t, { firstPrompt, summary, renamed = {} }) {
  const root = await mkdtemp(join(tmpdir(), 'ag-title-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const brainRoot = join(root, 'brain'), dataDir = join(root, 'data');
  const logs = join(brainRoot, ID, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const now = Date.now();
  await writeFile(join(logs, 'transcript.jsonl'), JSON.stringify({
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(now).toISOString(),
    content: `<USER_REQUEST>\n${firstPrompt}\n</USER_REQUEST>`
  }) + '\n');
  await writeFile(join(dataDir, 'auto_renamed_titles.json'), JSON.stringify({ installedAtMs: now - 60000, renamed }));
  const calls = [];
  const client = {
    async call(method, body) {
      calls.push({ method, body });
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [ID]: { summary, lastModifiedTime: new Date(now).toISOString() } } };
      }
      return {};
    }
  };
  return { renamer: new TitleRenamer({ client, dataDir, brainRoot }), calls };
}

const renames = calls => calls.filter(c => c.method === 'UpdateConversationAnnotations').map(c => c.body.annotations.title);

test('a host title that is the raw first prompt gets compacted to a short title', async t => {
  const { renamer, calls } = await setup(t, { firstPrompt: RAW, summary: RAW });
  await renamer.runSync(ID, true);
  const [title] = renames(calls);
  assert.ok(title, 'expected one rename');
  assert.ok(Array.from(title).length <= 18, `title too long: ${title}`);
  assert.doesNotMatch(title, /clau$/);
  assert.equal(renamer.state.renamed[ID].compacted, true);
});

test('a raw title locked by an older version is compacted once, then left alone', async t => {
  const { renamer, calls } = await setup(t, {
    firstPrompt: RAW, summary: RAW,
    renamed: { [ID]: { title: RAW, locked: true, updatedAt: 1 } }
  });
  await renamer.runSync(ID, true);
  assert.equal(renames(calls).length, 1);
  calls.length = 0;
  await renamer.runSync(ID, true);
  assert.equal(renames(calls).length, 0);
});

test('a short Chinese title set by the user is never touched', async t => {
  const { renamer, calls } = await setup(t, { firstPrompt: RAW, summary: '号池排查' });
  await renamer.runSync(ID, true);
  assert.deepEqual(renames(calls), []);
  assert.equal(renamer.state.renamed[ID].title, '号池排查');
});

test('a long title that does not match the first prompt is kept as the user wrote it', async t => {
  const custom = '这是我自己手动起的一个很长很长的会话标题用于测试不应该被改';
  const { renamer, calls } = await setup(t, { firstPrompt: RAW, summary: custom });
  await renamer.runSync(ID, true);
  assert.deepEqual(renames(calls), []);
});

test('summarizeToTitle never cuts an English word in half', () => {
  const r = new TitleRenamer({ client: null, dataDir: tmpdir() });
  assert.equal(r.summarizeToTitle(RAW), 'MacMini 上的claude号池');
  assert.equal(r.summarizeToTitle('本机磁盘剩余空间'), '本机磁盘剩余空间');
});

test('short Chinese greeting stays provisional without writing dummy 新建中文对话, then upgrades on substantive prompt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ag-title-prov-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const brainRoot = join(root, 'brain'), dataDir = join(root, 'data');
  const logs = join(brainRoot, ID, '.system_generated', 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const now = Date.now();
  const transcriptFile = join(logs, 'transcript.jsonl');
  await writeFile(transcriptFile, JSON.stringify({
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(now).toISOString(),
    content: '<USER_REQUEST>\n你好\n</USER_REQUEST>'
  }) + '\n');
  await writeFile(join(dataDir, 'auto_renamed_titles.json'), JSON.stringify({ installedAtMs: now - 60000, renamed: {} }));

  const calls = [];
  const client = {
    async call(method, body) {
      calls.push({ method, body });
      if (method === 'GetAllCascadeTrajectories') {
        return { trajectorySummaries: { [ID]: { summary: 'Greeting', lastModifiedTime: new Date(now).toISOString() } } };
      }
      return {};
    }
  };
  const renamer = new TitleRenamer({ client, dataDir, brainRoot });
  await renamer.runSync(ID, true);
  assert.deepEqual(renames(calls), [], 'Must never write dummy 新建中文对话 onto server annotations');
  assert.equal(renamer.state.renamed[ID].provisional, true);
  assert.equal(renamer.state.renamed[ID].title, '');

  // Append a large tool log (>60KB) + second substantive Chinese prompt within 192KB window
  const filler = JSON.stringify({ step_index: 1, type: 'TOOL_RESULT', content: 'x'.repeat(65000) }) + '\n';
  const secondPrompt = JSON.stringify({
    step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(now + 1000).toISOString(),
    content: '<USER_REQUEST>\n帮我检查神笔运维号池告警问题\n</USER_REQUEST>'
  }) + '\n';
  const prevTranscript = await (await import('node:fs/promises')).readFile(transcriptFile, 'utf8');
  await writeFile(transcriptFile, prevTranscript + filler + secondPrompt);

  await renamer.runSync(ID, true);
  assert.deepEqual(renames(calls), ['检查神笔运维号池告警问题']);
  assert.equal(renamer.state.renamed[ID].locked, true);
  assert.equal(renamer.state.renamed[ID].provisional, false);
});

test('legacy stuck 新建中文对话 provisional entries self-heal by clearing server annotation', async t => {
  const { renamer, calls } = await setup(t, {
    firstPrompt: '在吗',
    summary: '新建中文对话',
    renamed: { [ID]: { title: '新建中文对话', provisional: true, locked: false, updatedAt: 1 } }
  });
  await renamer.runSync(null, true);
  assert.deepEqual(renames(calls), [''], 'Legacy 新建中文对话 annotation must be cleared once so host summary shows');
  assert.equal(renamer.state.renamed[ID].title, '');
  assert.equal(renamer.state.renamed[ID].provisional, true);

  // Subsequent sweep does not spam empty annotation updates
  calls.length = 0;
  await renamer.runSync(null, true);
  assert.deepEqual(renames(calls), []);
});

test('more than 4 legacy 新建中文对话 conversations outside top-6 all drain without queue starvation, including untracked entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ag-title-drain-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const brainRoot = join(root, 'brain'), dataDir = join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const now = Date.now();

  // 6 recent normal chats occupy top-6; 5 tracked legacy provisional chats + 1 untracked legacy chat sit older than top-6
  const summaries = {};
  const renamed = {};
  for (let i = 0; i < 6; i++) {
    const cid = `10000000-0000-0000-0000-00000000000${i}`;
    summaries[cid] = { summary: `正常任务 ${i}`, lastModifiedTime: new Date(now - i * 1000).toISOString() };
    renamed[cid] = { title: `正常任务 ${i}`, locked: true, updatedAt: now };
  }
  const legacyIds = [];
  for (let i = 0; i < 6; i++) {
    const cid = `20000000-0000-0000-0000-00000000000${i}`;
    legacyIds.push(cid);
    summaries[cid] = { summary: '新建中文对话', lastModifiedTime: new Date(now - 100000 - i * 1000).toISOString() };
    const logs = join(brainRoot, cid, '.system_generated', 'logs');
    await mkdir(logs, { recursive: true });
    await writeFile(join(logs, 'transcript.jsonl'), JSON.stringify({
      step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: new Date(now - 100000).toISOString(),
      content: '<USER_REQUEST>\n你好\n</USER_REQUEST>'
    }) + '\n');
    // Leave legacyIds[5] untracked in auto_renamed_titles.json to test untracked summary='新建中文对话' recovery too
    if (i < 5) renamed[cid] = { title: '新建中文对话', provisional: true, locked: false, updatedAt: 1 };
  }
  await writeFile(join(dataDir, 'auto_renamed_titles.json'), JSON.stringify({ installedAtMs: now - 500000, renamed }));

  const clearedIds = [];
  const client = {
    async call(method, body) {
      if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries: summaries };
      if (method === 'UpdateConversationAnnotations') {
        clearedIds.push(body.cascadeId);
        // Simulate server clearing annotation back to host summary
        if (body.annotations.title === '') summaries[body.cascadeId].summary = 'Greeting';
      }
      return {};
    }
  };
  const renamer = new TitleRenamer({ client, dataDir, brainRoot });
  await renamer.runSync(null, true);
  assert.equal(clearedIds.length, 4, 'First sweep heals 4 legacy entries');
  await renamer.runSync(null, true);
  assert.equal(clearedIds.length, 6, 'Second sweep heals remaining 2 legacy entries without starvation');
  assert.deepEqual(new Set(clearedIds), new Set(legacyIds));

  // Third sweep makes zero RPC updates since none of the healed provisional chats received new messages
  await renamer.runSync(null, true);
  assert.equal(clearedIds.length, 6);
  for (const cid of legacyIds) {
    assert.notEqual(renamer.state.renamed[cid]?.title, '新建中文对话');
  }
});

test('background compaction leaves pre-install prompts alone even after recent activity', async t => {
  for (const recentlyModified of [true, false]) {
    const { renamer, calls } = await setup(t, { firstPrompt: RAW, summary: RAW });
    const state = await renamer.loadState();
    if (recentlyModified) {
      const file = join(renamer.brainRoot, ID, '.system_generated', 'logs', 'transcript.jsonl');
      await writeFile(file, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: RAW,
        created_at: new Date(state.installedAtMs - 60000).toISOString() }));
    } else {
      state.installedAtMs = Date.now() + 1000;
    }
    await renamer.runSync(null, true);
    assert.deepEqual(renames(calls), []);
  }
});

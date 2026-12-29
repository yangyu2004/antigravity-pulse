import importlib.util
import json
from unittest.mock import patch
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / 'compat' / 'todo-cli.py'
MANAGE = ROOT / 'manage.py'


class TodoCliTests(unittest.TestCase):
    def _run_cli(self, *args, todos_file, via_manage=False):
        cmd = [sys.executable, str(MANAGE), 'todo', '--file', str(todos_file), *args] if via_manage else [
            sys.executable, str(CLI), '--file', str(todos_file), *args
        ]
        return subprocess.run(cmd, capture_output=True, text=True, check=False)

    def test_dispatch_preserves_concurrent_report_and_new_assignee(self):
        self._concurrent_dispatch(spawn=False)

    def test_new_conversation_preserves_concurrent_report_and_new_assignee(self):
        self._concurrent_dispatch(spawn=True)

    def _concurrent_dispatch(self, spawn):
        spec = importlib.util.spec_from_file_location('pulse_todo', CLI)
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'todos.json'
            target = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
            other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
            item = json.loads(self._run_cli('add', 'Job', '--json', todos_file=path).stdout)['item']

            def send(*args, **kwargs):
                # The panel writes to the same file while the CLI awaits delivery.
                script = (
                    "import { TodoStore } from './compat/todos.mjs';"
                    "const store = new TodoStore({ file: process.argv[1] });"
                    "await store.apply({ action:'report', id:process.argv[2], status:'done', message:'Completed' });"
                    "await store.apply({ action:'assign', id:process.argv[2], assigneeConversationId:process.argv[3] });"
                )
                subprocess.run(['node', '--input-type=module', '-e', script, str(path), item['id'], other],
                               cwd=ROOT, check=True, timeout=15)

            def create(method, body):
                if method == 'GetConversation':
                    return {}
                self.assertEqual(method, 'CreateConversation')
                self.assertIn(item['id'], body['prompt'][0]['text'])
                send()
                return {'conversation': {'id': target}}

            destination = ['--new-title', 'New'] if spawn else ['--to', target, '--assignee-title', 'Original']
            with patch.object(cli, '_ls_endpoint'), patch.object(cli, '_send_agentapi_message', side_effect=send) as deliver, \
                    patch.object(cli, '_call_conversation_service', side_effect=create):
                self.assertEqual(cli.main(['--file', str(path), 'dispatch', item['id'], *destination]), 0)
                self.assertEqual(deliver.call_count, 0 if spawn else 1)
            doc = cli._read_doc(path)
            saved = doc['items'][0]
            self.assertEqual((saved['status'], saved['assigneeConversationId']), ('done', other))
            self.assertTrue(saved['completedAt'])
            self.assertEqual(saved['reports'][0]['message'], 'Completed')
            self.assertEqual(saved['dispatchCount'], 1)
            self.assertEqual(doc['events'][0]['toConversationId'], target)
            self.assertEqual(doc['events'][0]['status'], 'done')

    def test_reopen_on_full_board_does_not_evict_or_exceed_active_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'todos.json'
            path.write_text(json.dumps({'schema': 1, 'items': [
                {'id': f'item{i}', 'title': f'Task {i}', 'done': i >= 199} for i in range(300)]}))
            self.assertEqual(self._run_cli('undone', 'item199', todos_file=path).returncode, 0)
            self.assertEqual(len(json.loads(path.read_text())['items']), 300)
            for command in [('undone', 'item200'), ('report', 'item200', '--status', 'review', '--message', 'check'),
                            ('assign', 'item200', '--clear', '--status', 'todo')]:
                result = self._run_cli(*command, todos_file=path)
                self.assertIn('Todo list is full', result.stderr)

    def test_add_list_done_undone_remove_and_clear_done(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'todos.json'
            r1 = self._run_cli('add', '整理发布清单', '--group', '发布', '--priority', 'high', '--source', 'ai', '--json', todos_file=target)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            item1 = json.loads(r1.stdout)['item']
            self.assertEqual(item1['priority'], 'high')
            self.assertEqual(item1['source'], 'ai')
            self.assertEqual(item1['group'], '发布')

            if sys.platform != 'win32':
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)

            # Dedupe active add updates instead of duplicating
            r_dup = self._run_cli('add', '  整理发布清单 ', '--note', '含校验和', '--source', 'ai', '--json', todos_file=target, via_manage=True)
            self.assertEqual(r_dup.returncode, 0, r_dup.stderr)
            self.assertEqual(json.loads(r_dup.stdout)['action'], 'updated')

            r2 = self._run_cli('add', '补写用户文档', '--group', '文档', '--json', todos_file=target)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            item2 = json.loads(r2.stdout)['item']

            r_list = self._run_cli('list', '--json', todos_file=target, via_manage=True)
            self.assertEqual(r_list.returncode, 0, r_list.stderr)
            listed = json.loads(r_list.stdout)
            self.assertEqual(listed['activeCount'], 2)
            self.assertEqual(listed['items'][0]['title'], '整理发布清单')

            # Done via unique prefix
            r_done = self._run_cli('done', item1['id'][:4], '--json', todos_file=target)
            self.assertEqual(r_done.returncode, 0, r_done.stderr)
            self.assertTrue(json.loads(r_done.stdout)['item']['done'])

            r_undone = self._run_cli('undone', item1['id'], '--json', todos_file=target)
            self.assertEqual(r_undone.returncode, 0, r_undone.stderr)
            self.assertFalse(json.loads(r_undone.stdout)['item']['done'])

            self._run_cli('done', item1['id'], todos_file=target)
            r_clear = self._run_cli('clear-done', '--json', todos_file=target)
            self.assertEqual(r_clear.returncode, 0, r_clear.stderr)
            self.assertEqual(json.loads(r_clear.stdout)['cleared'], 1)

            r_rm = self._run_cli('remove', item2['id'], '--json', todos_file=target)
            self.assertEqual(r_rm.returncode, 0, r_rm.stderr)
            self.assertTrue(json.loads(r_rm.stdout)['softDeleted'])
            r_empty = self._run_cli('list', '--all', '--json', todos_file=target)
            self.assertEqual(len(json.loads(r_empty.stdout)['items']), 0)
            self.assertEqual(json.loads(r_empty.stdout)['trashCount'], 1)

            # Restore soft-deleted item via prefix, then soft-delete and empty trash
            r_rest = self._run_cli('restore', item2['id'][:4], '--json', todos_file=target)
            self.assertEqual(r_rest.returncode, 0, r_rest.stderr)
            self.assertEqual(json.loads(r_rest.stdout)['item']['title'], '补写用户文档')
            self._run_cli('remove', item2['id'], todos_file=target)
            r_trash = self._run_cli('trash', '--json', todos_file=target)
            self.assertEqual(json.loads(r_trash.stdout)['trashCount'], 1)
            r_emp_trash = self._run_cli('trash', '--empty', '--json', todos_file=target)
            self.assertEqual(json.loads(r_emp_trash.stdout)['emptied'], 1)

    def test_sync_batch_and_ambiguous_prefix_protection(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'todos.json'
            payload = json.dumps([
                {'title': '核对 2.36 兼容性', 'group': '维护', 'priority': 'high'},
                {'title': '同步 GitHub Release', 'group': '发布', 'priority': 'normal'},
            ], ensure_ascii=False)
            r = self._run_cli('sync', '--json', payload, '--output-json', todos_file=target)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(json.loads(r.stdout)['added'], 2)

            # Second sync updates one and completes the other
            payload2 = json.dumps([
                {'title': '核对 2.36 兼容性', 'done': True},
                {'title': '同步 GitHub Release', 'priority': 'high', 'note': '升到 0.9.12'},
            ], ensure_ascii=False)
            r2 = self._run_cli('sync', '--json', payload2, '--output-json', todos_file=target)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            res2 = json.loads(r2.stdout)
            self.assertEqual(res2['completed'], 1)
            self.assertEqual(res2['updated'], 1)

            # Force colliding prefixes to verify ambiguity rejection
            doc = json.loads(target.read_text(encoding='utf-8'))
            doc['items'][0]['id'] = 'aaaa1111'
            doc['items'][1]['id'] = 'aaaa2222'
            target.write_text(json.dumps(doc), encoding='utf-8')
            r_amb = self._run_cli('remove', 'aaaa', todos_file=target)
            self.assertNotEqual(r_amb.returncode, 0)
            self.assertIn('Ambiguous', r_amb.stderr)

            # Empty or whitespace ID must never match even when only 1 item remains
            self._run_cli('remove', 'aaaa2222', todos_file=target)
            r_empty_id = self._run_cli('remove', '   ', todos_file=target)
            self.assertNotEqual(r_empty_id.returncode, 0)
            self.assertIn('required', r_empty_id.stderr.lower())

            # Empty --json "" must fail immediately instead of blocking on stdin
            r_empty_json = self._run_cli('sync', '--json', '', todos_file=target)
            self.assertNotEqual(r_empty_json.returncode, 0)

    def test_node_and_python_interop(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / 'todos.json'
            r = self._run_cli('add', '跨进程互通测试', '--group', '互通', '--priority', 'high', '--source', 'ai', todos_file=target)
            self.assertEqual(r.returncode, 0, r.stderr)

            node_code = (
                "import { TodoStore } from './compat/todos.mjs';"
                f"const s = new TodoStore({{ file: {json.dumps(str(target))} }});"
                "const snap = await s.get();"
                "console.log(JSON.stringify(snap));"
                "await s.apply({ action: 'add', title: 'Node 写入项', group: '互通' });"
            )
            nr = subprocess.run(['node', '--input-type=module', '-e', node_code], cwd=str(ROOT), capture_output=True, text=True, check=False)
            self.assertEqual(nr.returncode, 0, nr.stderr)
            snap = json.loads(nr.stdout)
            self.assertEqual(snap['activeCount'], 1)
            self.assertEqual(snap['items'][0]['title'], '跨进程互通测试')

            r_list = self._run_cli('list', '--json', todos_file=target)
            self.assertEqual(r_list.returncode, 0, r_list.stderr)
            listed = json.loads(r_list.stdout)
            self.assertEqual(listed['activeCount'], 2)
            self.assertEqual({x['title'] for x in listed['items']}, {'跨进程互通测试', 'Node 写入项'})

    def test_blackboard_coordinator_assign_dispatch_report_and_conversations(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        coord_id = '11111111-1111-1111-1111-111111111111'
        worker_id = '22222222-2222-2222-2222-222222222222'
        spawned_id = '33333333-3333-3333-3333-333333333333'
        rpc_log = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(length).decode('utf-8')) if length else {}
                rpc_log.append((self.path, self.headers.get('x-antigravity-csrf-token'), body))
                if self.path.endswith('/ListConversations'):
                    resp = {'conversations': [
                        {'id': coord_id, 'annotations': {'title': '总控对话'}, 'state': {'runState': 'RUN_STATE_IDLE'}},
                        {'id': worker_id, 'annotations': {'title': '运维群对话'}, 'state': {'runState': 'RUN_STATE_RUNNING'}},
                    ]}
                elif self.path.endswith('/GetConversation'):
                    cid = body.get('conversationId')
                    title = '总控对话' if cid == coord_id else '运维群对话'
                    resp = {'id': cid, 'annotations': {'title': title}, 'state': {'runState': 'RUN_STATE_IDLE'}}
                elif self.path.endswith('/CreateConversation'):
                    resp = {'conversation': {'id': spawned_id, 'annotations': {'title': body.get('title', '')}, 'state': {'runState': 'RUN_STATE_RUNNING'}}}
                else:
                    resp = {}
                data = json.dumps(resp).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = HTTPServer(('127.0.0.1', 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                file = tmp_path / 'todos.json'
                agentapi_log = tmp_path / 'agentapi.jsonl'
                fake_exe = tmp_path / 'fake_agentapi.py'
                fake_exe.write_text(
                    '#!/usr/bin/env python3\n'
                    'import json, os, sys\n'
                    f'with open({str(agentapi_log)!r}, "a", encoding="utf-8") as fh:\n'
                    '    fh.write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\\n")\n',
                    encoding='utf-8',
                )
                fake_exe.chmod(0o755)
                env = {
                    **os.environ,
                    'ANTIGRAVITY_LS_ADDRESS': f'127.0.0.1:{port}',
                    'ANTIGRAVITY_CSRF_TOKEN': 'tok-123',
                    'ANTIGRAVITY_AGENTAPI_EXE': str(fake_exe),
                    'ANTIGRAVITY_CONVERSATION_ID': coord_id,
                }

                # Reject non-loopback LS address on both conversations AND dispatch (no orphan created!)
                bad_env = {**env, 'ANTIGRAVITY_LS_ADDRESS': 'example.com:8080'}
                r_bad = subprocess.run([sys.executable, str(CLI), '--file', str(file), 'conversations'], capture_output=True, text=True, env=bad_env)
                self.assertNotEqual(r_bad.returncode, 0)
                self.assertIn('loopback', r_bad.stderr)
                r_bad_disp = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'dispatch',
                    '--title', '不应产生孤儿待办', '--to', worker_id,
                ], capture_output=True, text=True, env=bad_env)
                self.assertNotEqual(r_bad_disp.returncode, 0)
                self.assertFalse(file.exists(), 'Failed upfront validation must not create orphan todos.json')
                r_bad_model = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'dispatch',
                    '--title', '非法模型名', '--new-title', '新对话', '--model', 'bad model with spaces!',
                ], capture_output=True, text=True, env=env)
                self.assertNotEqual(r_bad_model.returncode, 0)
                self.assertFalse(file.exists())

                # List conversations
                r_convs = subprocess.run([sys.executable, str(CLI), '--file', str(file), 'conversations', '--json'], capture_output=True, text=True, env=env)
                self.assertEqual(r_convs.returncode, 0, r_convs.stderr)
                convs = json.loads(r_convs.stdout)['conversations']
                self.assertEqual(len(convs), 2)
                self.assertTrue(convs[1]['running'])

                # Set coordinator using --current
                r_coord = subprocess.run([sys.executable, str(CLI), '--file', str(file), 'coordinator', 'set', '--current', '--json'], capture_output=True, text=True, env=env)
                self.assertEqual(r_coord.returncode, 0, r_coord.stderr)
                self.assertEqual(json.loads(r_coord.stdout)['coordinator']['title'], '总控对话')

                # Dispatch new todo to existing conversation
                r_disp = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'dispatch',
                    '--title', '清理1号机外链', '--priority', 'high', '--group', '运维',
                    '--to', worker_id, '--instruction', '先只读核对', '--json',
                ], capture_output=True, text=True, env=env)
                self.assertEqual(r_disp.returncode, 0, r_disp.stderr)
                disp = json.loads(r_disp.stdout)
                todo_id = disp['todoId']
                self.assertEqual(disp['conversationId'], worker_id)
                self.assertEqual(disp['item']['status'], 'in_progress')

                # Dispatch spawning a new conversation
                r_spawn = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'dispatch',
                    '--title', '重构监控脚本', '--new-title', '专项：监控脚本重构', '--model', 'pro', '--json',
                ], capture_output=True, text=True, env=env)
                self.assertEqual(r_spawn.returncode, 0, r_spawn.stderr)
                self.assertEqual(json.loads(r_spawn.stdout)['conversationId'], spawned_id)

                # Worker reports completion and notifies coordinator
                worker_env = {**env, 'ANTIGRAVITY_CONVERSATION_ID': worker_id}
                r_rep = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'report', todo_id,
                    '--status', 'done', '--message', '17篇外链已全部关闭', '--notify-coordinator', '--json',
                ], capture_output=True, text=True, env=worker_env)
                self.assertEqual(r_rep.returncode, 0, r_rep.stderr)
                rep = json.loads(r_rep.stdout)
                self.assertTrue(rep['notified'])
                self.assertEqual(rep['item']['status'], 'done')
                self.assertTrue(rep['item']['done'])

                # Verify list --status done works without requiring --all/--done
                r_done_list = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'list', '--status', 'done', '--json',
                ], capture_output=True, text=True, env=env)
                self.assertEqual(r_done_list.returncode, 0, r_done_list.stderr)
                self.assertEqual(len(json.loads(r_done_list.stdout)['items']), 1)

                # Verify agentapi calls use --title= and -- before positional args
                calls = [json.loads(line) for line in agentapi_log.read_text(encoding='utf-8').splitlines()]
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0][:2], ['agentapi', 'send-message'])
                self.assertIn('--', calls[0])
                self.assertIn(worker_id, calls[0])
                self.assertIn(coord_id, calls[1])
                self.assertIn('17篇外链已全部关闭', calls[1][-1])

                # Board overview JSON
                r_board = subprocess.run([sys.executable, str(CLI), '--file', str(file), 'board', '--all', '--json'], capture_output=True, text=True, env=env)
                self.assertEqual(r_board.returncode, 0, r_board.stderr)
                board = json.loads(r_board.stdout)
                self.assertEqual(board['statusCounts']['done'], 1)
                self.assertEqual(board['statusCounts']['in_progress'], 1)
                self.assertGreaterEqual(len(board['events']), 4)
        finally:
            server.shutdown()
            server.server_close()

    def test_due_date_filtering_overdue_and_reschedule(self):
        from datetime import datetime, timedelta
        today = datetime.now().astimezone().date()
        two_days_ago = (today - timedelta(days=2)).isoformat()
        yesterday = (today - timedelta(days=1)).isoformat()
        today_s = today.isoformat()
        tomorrow_s = (today + timedelta(days=1)).isoformat()

        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'todos.json'
            r1 = self._run_cli('add', '两天前延期', '--due', two_days_ago, '--json', todos_file=file)
            self.assertEqual(r1.returncode, 0, r1.stderr)
            id_old1 = json.loads(r1.stdout)['item']['id']

            r2 = self._run_cli('add', '昨天延期', '--due', yesterday, '--json', todos_file=file)
            self.assertEqual(r2.returncode, 0, r2.stderr)
            id_old2 = json.loads(r2.stdout)['item']['id']

            r3 = self._run_cli('add', '今日任务', '--due', 'today', '--json', todos_file=file)
            self.assertEqual(r3.returncode, 0, r3.stderr)
            self.assertEqual(json.loads(r3.stdout)['item']['dueDate'], today_s)

            r4 = self._run_cli('add', '明日任务', '--due', 'tomorrow', '--json', todos_file=file)
            self.assertEqual(r4.returncode, 0, r4.stderr)
            self.assertEqual(json.loads(r4.stdout)['item']['dueDate'], tomorrow_s)

            r5 = self._run_cli('add', '无日期任务', '--json', todos_file=file)
            self.assertEqual(r5.returncode, 0, r5.stderr)
            id_unsched = json.loads(r5.stdout)['item']['id']

            # Invalid due date fails cleanly
            r_bad = self._run_cli('add', '非法日期', '--due', '2026-02-30', todos_file=file)
            self.assertNotEqual(r_bad.returncode, 0)

            # list --overdue returns oldest first
            r_ov = self._run_cli('list', '--overdue', '--json', todos_file=file)
            self.assertEqual(r_ov.returncode, 0, r_ov.stderr)
            ov_data = json.loads(r_ov.stdout)
            self.assertEqual(ov_data['today'], today_s)
            self.assertEqual(ov_data['overdueCount'], 2)
            self.assertEqual([x['id'] for x in ov_data['items']], [id_old1, id_old2])

            # list --date today, --week & --unscheduled
            r_td = self._run_cli('list', '--date', 'today', '--json', todos_file=file)
            self.assertEqual(len(json.loads(r_td.stdout)['items']), 1)
            r_wk = self._run_cli('list', '--week', '--json', todos_file=file)
            self.assertEqual(r_wk.returncode, 0, r_wk.stderr)
            self.assertGreaterEqual(len(json.loads(r_wk.stdout)['items']), 1)
            r_un = self._run_cli('list', '--unscheduled', '--json', todos_file=file)
            self.assertEqual([x['id'] for x in json.loads(r_un.stdout)['items']], [id_unsched])

            # board text highlights overdue section
            r_bd_txt = self._run_cli('board', todos_file=file)
            self.assertEqual(r_bd_txt.returncode, 0, r_bd_txt.stderr)
            self.assertIn('已延期任务', r_bd_txt.stdout)
            self.assertIn('延期2天', r_bd_txt.stdout)

            # dispatch --dry-run includes dueDate & overdue marker
            r_dry = self._run_cli('dispatch', id_old1, '--to', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '--dry-run', todos_file=file)
            self.assertEqual(r_dry.returncode, 0, r_dry.stderr)
            self.assertIn(f'计划日期：{two_days_ago}', r_dry.stdout)
            self.assertIn('已延期 2 天', r_dry.stdout)

            # reschedule single item & clear
            r_rs1 = self._run_cli('reschedule', id_unsched, '--due', '+2d', '--json', todos_file=file)
            self.assertEqual(r_rs1.returncode, 0, r_rs1.stderr)
            self.assertEqual(json.loads(r_rs1.stdout)['item']['dueDate'], (today + timedelta(days=2)).isoformat())

            r_rs_clr = self._run_cli('reschedule', id_unsched, '--due', 'none', '--json', todos_file=file)
            self.assertEqual(r_rs_clr.returncode, 0, r_rs_clr.stderr)
            self.assertIsNone(json.loads(r_rs_clr.stdout)['item']['dueDate'])

            # reschedule --all-overdue moves both overdue items to today
            r_rs_all = self._run_cli('reschedule', '--all-overdue', '--due', 'today', '--json', todos_file=file)
            self.assertEqual(r_rs_all.returncode, 0, r_rs_all.stderr)
            rs_all = json.loads(r_rs_all.stdout)
            self.assertEqual(rs_all['rescheduled'], 2)
            self.assertEqual(rs_all['dueDate'], today_s)

            r_ov2 = self._run_cli('list', '--overdue', '--json', todos_file=file)
            self.assertEqual(json.loads(r_ov2.stdout)['overdueCount'], 0)

            # sync supports dueDate (empty string preserves existing date; explicit 'none' clears)
            payload = json.dumps([
                {'title': '同步日期任务', 'dueDate': 'today'},
                {'title': '今日任务', 'note': '保留日期', 'dueDate': ''},
            ])
            r_sync = self._run_cli('sync', '--json', payload, '--output-json', todos_file=file)
            self.assertEqual(r_sync.returncode, 0, r_sync.stderr)
            r_all = self._run_cli('list', '--json', todos_file=file)
            by_title = {x['title']: x for x in json.loads(r_all.stdout)['items']}
            self.assertEqual(by_title['同步日期任务']['dueDate'], today_s)
            self.assertEqual(by_title['今日任务']['dueDate'], today_s)
            r_clr_sync = self._run_cli('sync', '--json', json.dumps([{'title': '同步日期任务', 'dueDate': 'none'}]), '--output-json', todos_file=file)
            self.assertEqual(r_clr_sync.returncode, 0, r_clr_sync.stderr)
            r_all2 = self._run_cli('list', '--json', todos_file=file)
            by_title2 = {x['title']: x for x in json.loads(r_all2.stdout)['items']}
            self.assertIsNone(by_title2['同步日期任务']['dueDate'])

    def test_selective_clear_done_and_rolling_eviction_past_300(self):
        from datetime import datetime, timedelta
        now = datetime.now().astimezone()
        old_iso = (now - timedelta(days=10)).isoformat()
        recent_iso = now.isoformat()

        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / 'todos.json'
            # Seed 120 old done items + 1 recent done item + 179 active items = 300 items
            items = []
            for i in range(120):
                items.append({
                    'id': f'old_{i:04d}',
                    'title': f'十天前完成 {i}',
                    'done': True,
                    'status': 'done',
                    'priority': 'normal',
                    'group': '归档',
                    'createdAt': old_iso,
                    'updatedAt': old_iso,
                    'completedAt': old_iso,
                })
            items.append({
                'id': 'recent01',
                'title': '今天刚完成',
                'done': True,
                'status': 'done',
                'priority': 'normal',
                'group': '今日',
                'createdAt': recent_iso,
                'updatedAt': recent_iso,
                'completedAt': recent_iso,
            })
            for i in range(179):
                items.append({
                    'id': f'act_{i:04d}',
                    'title': f'活跃任务 {i}',
                    'done': False,
                    'status': 'todo',
                    'priority': 'normal',
                    'group': '活跃',
                    'createdAt': recent_iso,
                    'updatedAt': recent_iso,
                    'completedAt': None,
                })
            file.write_text(json.dumps({'schema': 1, 'revision': 1, 'items': items}, ensure_ascii=False), encoding='utf-8')

            # Adding item #301 must evict oldest done item (old_0000) and succeed
            r_add = self._run_cli('add', '第180条活跃任务', '--group', '活跃', '--json', todos_file=file)
            self.assertEqual(r_add.returncode, 0, r_add.stderr)
            doc_after_add = json.loads(file.read_text(encoding='utf-8'))
            self.assertEqual(len(doc_after_add['items']), 300)
            ids_after_add = {x['id'] for x in doc_after_add['items']}
            self.assertNotIn('old_0000', ids_after_add)
            self.assertIn('recent01', ids_after_add)

            # clear-done --keep-days 3 removes the remaining 119 old done items while preserving recent01
            r_clr = self._run_cli('clear-done', '--keep-days', '3', '--json', todos_file=file)
            self.assertEqual(r_clr.returncode, 0, r_clr.stderr)
            clr_data = json.loads(r_clr.stdout)
            self.assertEqual(clr_data['cleared'], 119)
            doc_after_clr = json.loads(file.read_text(encoding='utf-8'))
            done_remaining = [x['id'] for x in doc_after_clr['items'] if x['done']]
            self.assertEqual(done_remaining, ['recent01'])

    def test_mechanical_verify_gate_3_strike_circuit_breaker_human_tier_and_accept_archive(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading

        coord_id = '11111111-1111-1111-1111-111111111111'
        worker_id = '22222222-2222-2222-2222-222222222222'
        spawned_id = '44444444-4444-4444-4444-444444444444'
        rpc_calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                length = int(self.headers.get('Content-Length', '0'))
                body = json.loads(self.rfile.read(length).decode('utf-8')) if length else {}
                rpc_calls.append((self.path, body))
                if self.path.endswith('/GetConversation'):
                    resp = {
                        'id': body.get('conversationId'),
                        'annotations': {'title': '20261228【总控】'},
                        'metadata': {'projectId': 'proj-shared-777'},
                        'state': {'runState': 'RUN_STATE_IDLE'},
                    }
                elif self.path.endswith('/CreateConversation'):
                    resp = {
                        'conversation': {
                            'id': spawned_id,
                            'annotations': {'title': body.get('title', '')},
                            'metadata': {'projectId': body.get('projectId', '')},
                            'state': {'runState': 'RUN_STATE_RUNNING'},
                        }
                    }
                elif self.path.endswith('/UpdateConversation'):
                    resp = {'id': body.get('conversationId'), 'annotations': body.get('annotations', {})}
                else:
                    resp = {}
                raw = json.dumps(resp).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        server = HTTPServer(('127.0.0.1', 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                tmp_path = Path(tmp)
                file = tmp_path / 'todos.json'
                flag_file = tmp_path / 'gate_ok.txt'
                agentapi_log = tmp_path / 'agentapi.jsonl'
                fake_exe = tmp_path / 'fake_agentapi.py'
                fake_exe.write_text(
                    '#!/usr/bin/env python3\n'
                    'import json, sys\n'
                    f'with open({str(agentapi_log)!r}, "a", encoding="utf-8") as fh:\n'
                    '    fh.write(json.dumps(sys.argv[1:], ensure_ascii=False) + "\\n")\n',
                    encoding='utf-8',
                )
                fake_exe.chmod(0o755)
                csrf_secret = 'superSecretCsrfToken12345'
                env = {
                    **os.environ,
                    'ANTIGRAVITY_LS_ADDRESS': f'127.0.0.1:{port}',
                    'ANTIGRAVITY_CSRF_TOKEN': csrf_secret,
                    'ANTIGRAVITY_AGENTAPI_EXE': str(fake_exe),
                    'ANTIGRAVITY_CONVERSATION_ID': coord_id,
                }
                # Simulate real Antigravity standalone conversation shell sentinel ('outside-of-project')
                # to prove automatic inheritance from coordinator still works!
                env['ANTIGRAVITY_PROJECT_ID'] = 'outside-of-project'

                subprocess.run([sys.executable, str(CLI), '--file', str(file), 'coordinator', 'set', '--current'], check=True, env=env, capture_output=True)

                # Verify Cmd checks flag_file AND tries to echo $ANTIGRAVITY_CSRF_TOKEN + CJK-adjacent sk-* + JSON quoted token
                fake_sk = 'sk-proj-' + 'SecretKey9876543210abcdef'
                fake_jkey = 'tok' + 'en'
                fake_jval = 'json' + 'Secret123'
                vcmd = f'{sys.executable} -c "import os, pathlib, sys; p=pathlib.Path({str(flag_file)!r}); print(\'密钥{fake_sk} {chr(123)}\\\"{fake_jkey}\\\": \\\"{fake_jval}\\\"{chr(125)} env=\'+os.environ.get(\'ANTIGRAVITY_CSRF_TOKEN\',\'CLEAN\')); sys.exit(0 if p.exists() else 1)"'

                # Dispatch new verify-tier task spawning new worker conversation -> MUST inherit proj-shared-777
                r_disp = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'dispatch',
                    '--title', '自动验真闭环任务', '--tier', 'verify', '--verify-cmd', vcmd, '--max-retries', '3',
                    '--new-title', '【子对话】验真测试', '--json',
                ], capture_output=True, text=True, env=env)
                self.assertEqual(r_disp.returncode, 0, r_disp.stderr)
                todo_id = json.loads(r_disp.stdout)['todoId']
                create_bodies = [b for p, b in rpc_calls if p.endswith('/CreateConversation')]
                self.assertEqual(create_bodies[0].get('projectId'), 'proj-shared-777')

                worker_env = {**env, 'ANTIGRAVITY_CONVERSATION_ID': spawned_id}

                # P1-3: Direct `todo-cli.py done <id>` MUST NOT bypass unverified verifyCmd gate!
                r_bypass = subprocess.run([sys.executable, str(CLI), '--file', str(file), 'done', todo_id], capture_output=True, text=True, env=worker_env)
                self.assertNotEqual(r_bypass.returncode, 0)
                self.assertIn('unverified gate', r_bypass.stderr)

                # Strike 1 & Strike 2: verification fails -> exit code 2, stays in_progress, secrets scrubbed!
                for expected_retry in (1, 2):
                    r_fail = subprocess.run([
                        sys.executable, str(CLI), '--file', str(file), 'report', todo_id,
                        '--status', 'done', '--message', '我以为改好了', '--notify-coordinator', '--json',
                    ], capture_output=True, text=True, env=worker_env)
                    self.assertEqual(r_fail.returncode, 2)
                    payload = json.loads(r_fail.stdout)
                    self.assertFalse(payload['verified'])
                    self.assertFalse(payload['circuitBroken'])
                    self.assertEqual(payload['retryCount'], expected_retry)
                    self.assertEqual(payload['item']['status'], 'in_progress')
                    self.assertFalse(payload['item']['done'])
                    summary = payload['item']['lastVerify']['summary']
                    self.assertNotIn('SecretKey9876543210', summary)
                    self.assertNotIn('jsonSecret123', summary)
                    self.assertNotIn(csrf_secret, summary)
                    self.assertIn('env=CLEAN', summary)

                # Strike 3: hits maxRetries=3 -> circuit breaker trips to 'blocked' & alerts coordinator!
                r_trip = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'report', todo_id,
                    '--status', 'done', '--message', '第三次盲试', '--notify-coordinator', '--json',
                ], capture_output=True, text=True, env=worker_env)
                self.assertEqual(r_trip.returncode, 2)
                trip_data = json.loads(r_trip.stdout)
                self.assertTrue(trip_data['circuitBroken'])
                self.assertEqual(trip_data['item']['status'], 'blocked')
                self.assertTrue(trip_data['notified'])

                # Now satisfy the verification gate -> report --status done passes!
                flag_file.write_text('ok', encoding='utf-8')
                r_pass = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'report', todo_id,
                    '--status', 'done', '--message', '根因已修复并通过校验', '--notify-coordinator', '--json',
                ], capture_output=True, text=True, env=worker_env)
                self.assertEqual(r_pass.returncode, 0, r_pass.stderr)
                pass_data = json.loads(r_pass.stdout)
                self.assertTrue(pass_data['verified'])
                self.assertEqual(pass_data['item']['status'], 'done')
                self.assertTrue(pass_data['item']['done'])
                self.assertEqual(pass_data['item']['retryCount'], 0)

                # Human-tier task: report --status done caps at 'review', then accept --archive closes & archives spawned_id!
                r_hum = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'add', '线上生产发布',
                    '--tier', 'human', '--assignee', spawned_id, '--json',
                ], capture_output=True, text=True, env=env)
                hum_id = json.loads(r_hum.stdout)['item']['id']
                r_hum_rep = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'report', hum_id,
                    '--status', 'done', '--message', '预检通过申请发布', '--json',
                ], capture_output=True, text=True, env=worker_env)
                self.assertEqual(r_hum_rep.returncode, 0)
                hum_rep_data = json.loads(r_hum_rep.stdout)
                self.assertTrue(hum_rep_data.get('awaitingHumanApproval'))
                self.assertEqual(hum_rep_data['item']['status'], 'review')
                self.assertFalse(hum_rep_data['item']['done'])

                r_acc = subprocess.run([
                    sys.executable, str(CLI), '--file', str(file), 'accept', hum_id,
                    '--archive', '--message', '批准上线', '--json',
                ], capture_output=True, text=True, env=env)
                self.assertEqual(r_acc.returncode, 0, r_acc.stderr)
                acc_data = json.loads(r_acc.stdout)
                self.assertTrue(acc_data['archived'])
                self.assertTrue(acc_data['item']['done'])
                update_bodies = [b for p, b in rpc_calls if p.endswith('/UpdateConversation')]
                self.assertEqual(update_bodies[-1], {'conversationId': spawned_id, 'annotations': {'archived': True}})
        finally:
            server.shutdown()
            server.server_close()


if __name__ == '__main__':
    unittest.main()

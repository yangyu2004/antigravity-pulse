import json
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
            r_empty = self._run_cli('list', '--all', '--json', todos_file=target)
            self.assertEqual(len(json.loads(r_empty.stdout)['items']), 0)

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


if __name__ == '__main__':
    unittest.main()

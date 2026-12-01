#!/usr/bin/env python3
"""Dependency-free CLI for the Antigravity Pulse global todo list (shared with UI & AI)."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import time
import uuid

SCHEMA_VERSION = 1
MAX_ITEMS = 200
MAX_TITLE_LEN = 140
MAX_GROUP_LEN = 24
MAX_NOTE_LEN = 240
MAX_SYNC_BATCH = 50
LOCK_TIMEOUT_SEC = 5.0
STALE_LOCK_SEC = 15.0
REAP_STALE_SEC = 10.0
VALID_PRIORITIES = ('high', 'normal', 'low')
VALID_SOURCES = ('manual', 'ai')
PRIORITY_RANK = {'high': 0, 'normal': 1, 'low': 2}
GUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.I)


def _load_platform_paths():
    path = Path(__file__).resolve().parent / 'platform_paths.py'
    spec = importlib.util.spec_from_file_location('pulse_paths', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.platform_paths()


def default_todos_file():
    override = os.environ.get('AG_PULSE_TODOS_FILE')
    if override:
        return Path(override).expanduser()
    paths = _load_platform_paths()
    return paths['settings'].parent / 'todos.json'


def _now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _clean_text(raw, max_len):
    if not isinstance(raw, str):
        return ''
    collapsed = re.sub(r'\s+', ' ', raw.replace('\r', ' ').replace('\n', ' ').replace('\t', ' ')).strip()
    return collapsed[:max_len]


def _norm_title(raw):
    return _clean_text(raw, MAX_TITLE_LEN).lower()


def _normalize_conv_id(raw):
    if isinstance(raw, str) and GUID_RE.match(raw.strip()):
        return raw.strip().lower()
    return None


def _is_pid_alive(pid):
    if type(pid) is not int or pid < 1:
        return False
    if sys.platform == 'win32':
        import ctypes
        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        ERROR_ACCESS_DENIED = 5
        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
        kernel32.GetExitCodeProcess.restype = ctypes.c_int
        kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
        kernel32.CloseHandle.restype = ctypes.c_int
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if not handle:
            return ctypes.get_last_error() == ERROR_ACCESS_DENIED
        try:
            code = ctypes.c_uint32(0)
            if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return True
            return code.value == STILL_ACTIVE
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _try_reap_stale_lock(lock_path: Path):
    reap_path = lock_path.with_name(lock_path.name + '.reap')
    reap_token = uuid.uuid4().hex
    got_reap = False
    try:
        fd = os.open(str(reap_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'wb') as fh:
            fh.write(json.dumps({'pid': os.getpid(), 'token': reap_token, 'createdAt': int(time.time() * 1000)}).encode('utf-8'))
        got_reap = True
    except FileExistsError:
        try:
            if time.time() - reap_path.stat().st_mtime > REAP_STALE_SEC:
                reap_path.unlink()
        except OSError:
            pass
        return
    except OSError:
        return
    try:
        st = lock_path.stat()
        holder = None
        try:
            holder = json.loads(lock_path.read_text(encoding='utf-8'))
        except (OSError, json.JSONDecodeError):
            pass
        pid = holder.get('pid') if isinstance(holder, dict) else None
        age = time.time() - st.st_mtime
        if (type(pid) is int and not _is_pid_alive(pid)) or age > STALE_LOCK_SEC:
            try:
                lock_path.unlink()
            except OSError:
                pass
    except FileNotFoundError:
        pass
    finally:
        if got_reap:
            try:
                cur = json.loads(reap_path.read_text(encoding='utf-8'))
                if isinstance(cur, dict) and cur.get('token') == reap_token:
                    reap_path.unlink()
            except (OSError, json.JSONDecodeError):
                pass


@contextmanager
def _file_lock(target: Path):
    target.parent.mkdir(parents=True, exist_ok=True)
    lock_path = target.with_name(target.name + '.lock')
    token = uuid.uuid4().hex
    deadline = time.monotonic() + LOCK_TIMEOUT_SEC
    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as fh:
                fh.write(json.dumps({'pid': os.getpid(), 'token': token, 'createdAt': int(time.time() * 1000)}).encode('utf-8'))
            break
        except FileExistsError:
            _try_reap_stale_lock(lock_path)
            if time.monotonic() >= deadline:
                raise RuntimeError('Todo lock timed out')
            time.sleep(0.025)
        except PermissionError:
            if sys.platform != 'win32' or time.monotonic() >= deadline:
                raise
            time.sleep(0.025)
    try:
        yield
    finally:
        try:
            cur = json.loads(lock_path.read_text(encoding='utf-8'))
            if isinstance(cur, dict) and cur.get('token') == token:
                lock_path.unlink()
        except (OSError, json.JSONDecodeError):
            pass


def _sort_items(items):
    def _ts(val):
        if not isinstance(val, str):
            return 0.0
        try:
            return datetime.fromisoformat(val.replace('Z', '+00:00')).timestamp()
        except ValueError:
            return 0.0

    return sorted(
        items,
        key=lambda x: (
            1 if x.get('done') else 0,
            PRIORITY_RANK.get(x.get('priority'), 1) if not x.get('done') else 0,
            -_ts(x.get('completedAt') or x.get('updatedAt')) if x.get('done') else -_ts(x.get('updatedAt')),
            str(x.get('id', '')),
        ),
    )


def _empty_doc():
    return {'schema': SCHEMA_VERSION, 'revision': 0, 'updatedAt': None, 'items': []}


def _read_doc(path: Path):
    if not path.exists():
        return _empty_doc()
    raw = json.loads(path.read_text(encoding='utf-8-sig'))
    if not isinstance(raw, dict) or raw.get('schema') != SCHEMA_VERSION or not isinstance(raw.get('items'), list):
        raise RuntimeError('Invalid todos.json schema')
    now_iso = _now_iso()
    items = []
    seen = set()
    for entry in raw['items']:
        if not isinstance(entry, dict):
            continue
        title = _clean_text(entry.get('title', ''), MAX_TITLE_LEN)
        if not title:
            continue
        item_id = entry.get('id')
        if not isinstance(item_id, str) or not re.match(r'^[a-zA-Z0-9_-]{4,64}$', item_id.strip()):
            item_id = uuid.uuid4().hex[:8]
        else:
            item_id = item_id.strip()
        if item_id in seen:
            item_id = uuid.uuid4().hex[:8]
        seen.add(item_id)
        done = entry.get('done') is True
        created = entry.get('createdAt') if isinstance(entry.get('createdAt'), str) else now_iso
        updated = entry.get('updatedAt') if isinstance(entry.get('updatedAt'), str) else created
        completed = (entry.get('completedAt') if isinstance(entry.get('completedAt'), str) else updated) if done else None
        items.append({
            'id': item_id,
            'title': title,
            'done': done,
            'priority': entry.get('priority') if entry.get('priority') in VALID_PRIORITIES else 'normal',
            'group': _clean_text(entry.get('group', ''), MAX_GROUP_LEN),
            'note': _clean_text(entry.get('note', ''), MAX_NOTE_LEN),
            'source': entry.get('source') if entry.get('source') in VALID_SOURCES else 'manual',
            'conversationId': _normalize_conv_id(entry.get('conversationId')),
            'createdAt': created,
            'updatedAt': updated,
            'completedAt': completed,
        })
        if len(items) >= MAX_ITEMS:
            break
    rev = raw.get('revision')
    return {
        'schema': SCHEMA_VERSION,
        'revision': rev if isinstance(rev, int) and rev >= 0 else 0,
        'updatedAt': raw.get('updatedAt') if isinstance(raw.get('updatedAt'), str) else None,
        'items': _sort_items(items),
    }


def _write_doc_atomic(path: Path, doc):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f'{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp')
    try:
        fd = os.open(str(tmp), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, 'wb') as fh:
            fh.write((json.dumps(doc, ensure_ascii=False, indent=2) + '\n').encode('utf-8'))
            fh.flush()
            os.fsync(fh.fileno())
        for attempt in range(9):
            try:
                os.replace(tmp, path)
                break
            except PermissionError:
                if sys.platform != 'win32' or attempt == 8:
                    raise
                time.sleep(0.025)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _find_by_id_or_prefix(items, target_id):
    query = target_id.strip() if isinstance(target_id, str) else ''
    if not query:
        raise RuntimeError('Todo ID is required')
    exact = [item for item in items if item['id'] == query]
    if exact:
        return exact[0]
    matches = [item for item in items if item['id'].startswith(query)]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise RuntimeError(f'Ambiguous todo ID prefix "{query}" ({len(matches)} matches); pass more characters.')
    raise RuntimeError(f'Todo item not found: {query}')


def _bump_and_save(path: Path, doc):
    now_ms = int(time.time() * 1000)
    doc['revision'] = max(now_ms, int(doc.get('revision', 0)) + 1)
    doc['updatedAt'] = _now_iso()
    doc['items'] = _sort_items(doc['items'])
    _write_doc_atomic(path, doc)
    return doc


def cmd_list(path: Path, args):
    doc = _read_doc(path)
    items = doc['items']
    if args.done:
        items = [x for x in items if x['done']]
    elif not args.all:
        items = [x for x in items if not x['done']]
    if args.group:
        items = [x for x in items if x.get('group') == args.group.strip()]
    if args.as_json:
        print(json.dumps({
            'file': str(path),
            'revision': doc['revision'],
            'activeCount': sum(1 for x in doc['items'] if not x['done']),
            'doneCount': sum(1 for x in doc['items'] if x['done']),
            'items': items,
        }, ensure_ascii=False, indent=2))
        return 0
    if not items:
        print('暂无待办事项。')
        return 0
    for item in items:
        mark = '✓' if item['done'] else '○'
        prio = '[高]' if item['priority'] == 'high' else ('[低]' if item['priority'] == 'low' else '')
        grp = f"#{item['group']}" if item.get('group') else ''
        src = '[AI]' if item.get('source') == 'ai' else ''
        meta = ' '.join(p for p in (prio, grp, src) if p)
        suffix = f'  ({meta})' if meta else ''
        print(f"{mark} {item['id']}  {item['title']}{suffix}")
    return 0


def cmd_add(path: Path, args):
    title = _clean_text(args.title, MAX_TITLE_LEN)
    if not title:
        raise RuntimeError('Todo title is required')
    group = _clean_text(args.group or '', MAX_GROUP_LEN)
    note = _clean_text(args.note or '', MAX_NOTE_LEN)
    conv_id = _normalize_conv_id(args.conversation_id)
    with _file_lock(path):
        doc = _read_doc(path)
        now_iso = _now_iso()
        existing = next((x for x in doc['items'] if _norm_title(x['title']) == _norm_title(title) and not x['done']), None)
        if existing and args.dedupe:
            if args.priority:
                existing['priority'] = args.priority
            if group:
                existing['group'] = group
            if note:
                existing['note'] = note
            existing['updatedAt'] = now_iso
            item = existing
            action = 'updated'
        else:
            if len(doc['items']) >= MAX_ITEMS:
                raise RuntimeError('Todo list is full (200 items max)')
            item = {
                'id': uuid.uuid4().hex[:8],
                'title': title,
                'done': False,
                'priority': args.priority or 'normal',
                'group': group,
                'note': note,
                'source': args.source,
                'conversationId': conv_id,
                'createdAt': now_iso,
                'updatedAt': now_iso,
                'completedAt': None,
            }
            doc['items'].insert(0, item)
            action = 'added'
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'action': action, 'item': item}, ensure_ascii=False))
    else:
        print(f"{'已更新' if action == 'updated' else '已添加'} [{item['id']}] {item['title']}")
    return 0


def cmd_sync(path: Path, args):
    if args.json_file is not None:
        payload = json.loads(Path(args.json_file).read_text(encoding='utf-8-sig'))
    elif args.json_str is not None:
        payload = json.loads(args.json_str)
    else:
        payload = json.loads(sys.stdin.read())
    if isinstance(payload, dict) and isinstance(payload.get('items'), list):
        entries = payload['items']
    elif isinstance(payload, list):
        entries = payload
    else:
        raise RuntimeError('Sync payload must be a JSON array or {"items": [...]}')
    if not entries or len(entries) > MAX_SYNC_BATCH:
        raise RuntimeError(f'Sync batch must contain 1..{MAX_SYNC_BATCH} items')
    default_conv = _normalize_conv_id(args.conversation_id)
    added, updated, completed = [], [], []
    with _file_lock(path):
        doc = _read_doc(path)
        now_iso = _now_iso()
        changed = False
        for raw in entries:
            if not isinstance(raw, dict):
                continue
            title = _clean_text(raw.get('title', ''), MAX_TITLE_LEN)
            if not title:
                continue
            key = _norm_title(title)
            want_done = raw.get('done') is True
            existing = next((x for x in doc['items'] if _norm_title(x['title']) == key and not x['done']), None)
            if existing is None and want_done:
                existing = next((x for x in doc['items'] if _norm_title(x['title']) == key), None)
            if existing is not None:
                item_changed = False
                if raw.get('priority') in VALID_PRIORITIES and existing['priority'] != raw['priority']:
                    existing['priority'] = raw['priority']
                    item_changed = True
                g = _clean_text(raw.get('group', ''), MAX_GROUP_LEN)
                if g and existing['group'] != g:
                    existing['group'] = g
                    item_changed = True
                n = _clean_text(raw.get('note', ''), MAX_NOTE_LEN)
                if n and existing['note'] != n:
                    existing['note'] = n
                    item_changed = True
                if want_done and not existing['done']:
                    existing['done'] = True
                    existing['completedAt'] = now_iso
                    item_changed = True
                    completed.append(existing['id'])
                elif item_changed:
                    updated.append(existing['id'])
                if item_changed:
                    existing['updatedAt'] = now_iso
                    changed = True
            else:
                if len(doc['items']) >= MAX_ITEMS:
                    raise RuntimeError('Todo list is full (200 items max)')
                new_item = {
                    'id': uuid.uuid4().hex[:8],
                    'title': title,
                    'done': want_done,
                    'priority': raw.get('priority') if raw.get('priority') in VALID_PRIORITIES else 'normal',
                    'group': _clean_text(raw.get('group', ''), MAX_GROUP_LEN),
                    'note': _clean_text(raw.get('note', ''), MAX_NOTE_LEN),
                    'source': raw.get('source') if raw.get('source') in VALID_SOURCES else args.source,
                    'conversationId': _normalize_conv_id(raw.get('conversationId')) or default_conv,
                    'createdAt': now_iso,
                    'updatedAt': now_iso,
                    'completedAt': now_iso if want_done else None,
                }
                doc['items'].insert(0, new_item)
                added.append(new_item['id'])
                changed = True
        if changed:
            _bump_and_save(path, doc)
    result = {'added': len(added), 'updated': len(updated), 'completed': len(completed), 'ids': added + updated + completed}
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(f"同步完成：新增 {len(added)} 条，更新 {len(updated)} 条，标记完成 {len(completed)} 条。")
    return 0


def cmd_set_done(path: Path, args, done: bool):
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        if item['done'] != done:
            item['done'] = done
            item['updatedAt'] = now_iso
            item['completedAt'] = now_iso if done else None
            _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'item': item}, ensure_ascii=False))
    else:
        print(f"{'已完成' if done else '已恢复待办'} [{item['id']}] {item['title']}")
    return 0


def cmd_remove(path: Path, args):
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        doc['items'] = [x for x in doc['items'] if x['id'] != item['id']]
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'removed': item['id']}, ensure_ascii=False))
    else:
        print(f"已删除 [{item['id']}] {item['title']}")
    return 0


def cmd_clear_done(path: Path, args):
    with _file_lock(path):
        doc = _read_doc(path)
        before = len(doc['items'])
        doc['items'] = [x for x in doc['items'] if not x['done']]
        removed = before - len(doc['items'])
        if removed:
            _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'cleared': removed}, ensure_ascii=False))
    else:
        print(f"已清理 {removed} 条已完成待办。")
    return 0


def build_parser(prog='todo-cli.py'):
    parser = argparse.ArgumentParser(prog=prog, description='Antigravity Pulse global todo organizer CLI')
    parser.add_argument('--file', type=Path, help='Override path to todos.json')
    sub = parser.add_subparsers(dest='todo_action', required=True)

    p_list = sub.add_parser('list', help='List todos (active by default)')
    p_list.add_argument('--all', action='store_true', help='Include completed todos')
    p_list.add_argument('--done', action='store_true', help='Show only completed todos')
    p_list.add_argument('--group', help='Filter by group name')
    p_list.add_argument('--json', dest='as_json', action='store_true')

    p_add = sub.add_parser('add', help='Add a todo item')
    p_add.add_argument('title', help='Todo title')
    p_add.add_argument('--group', default='', help='Optional category/project group')
    p_add.add_argument('--priority', choices=VALID_PRIORITIES, default=None)
    p_add.add_argument('--note', default='', help='Optional short note')
    p_add.add_argument('--source', choices=VALID_SOURCES, default='manual')
    p_add.add_argument('--conversation-id', default='', help='Optional source conversation GUID')
    p_add.add_argument('--no-dedupe', dest='dedupe', action='store_false', default=True)
    p_add.add_argument('--json', dest='as_json', action='store_true')

    p_sync = sub.add_parser('sync', help='Batch upsert todos from JSON (dedupes active items by title)')
    p_sync.add_argument('--json', dest='json_str', help='JSON array string')
    p_sync.add_argument('--json-file', help='Path to JSON file')
    p_sync.add_argument('--source', choices=VALID_SOURCES, default='ai')
    p_sync.add_argument('--conversation-id', default='', help='Optional source conversation GUID')
    p_sync.add_argument('--output-json', dest='as_json', action='store_true')

    for name in ('done', 'undone', 'remove'):
        p = sub.add_parser(name, help=f'Mark todo as {name}')
        p.add_argument('id', help='Todo ID or unique prefix')
        p.add_argument('--json', dest='as_json', action='store_true')

    p_clear = sub.add_parser('clear-done', help='Remove all completed todos')
    p_clear.add_argument('--json', dest='as_json', action='store_true')
    return parser


def main(argv=None, prog='todo-cli.py'):
    args = build_parser(prog=prog).parse_args(argv)
    path = args.file.expanduser() if args.file else default_todos_file()
    try:
        if args.todo_action == 'list':
            return cmd_list(path, args)
        if args.todo_action == 'add':
            return cmd_add(path, args)
        if args.todo_action == 'sync':
            return cmd_sync(path, args)
        if args.todo_action == 'done':
            return cmd_set_done(path, args, True)
        if args.todo_action == 'undone':
            return cmd_set_done(path, args, False)
        if args.todo_action == 'remove':
            return cmd_remove(path, args)
        if args.todo_action == 'clear-done':
            return cmd_clear_done(path, args)
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as err:
        print(f'Antigravity Pulse Todo: {err}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

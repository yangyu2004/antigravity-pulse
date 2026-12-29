#!/usr/bin/env python3
"""Dependency-free CLI for the Antigravity Pulse shared blackboard & todo list."""
import argparse
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid

SCHEMA_VERSION = 1
MAX_ITEMS = 300
MAX_ACTIVE_ITEMS = 200
MAX_TRASH_ITEMS = 100
MAX_TITLE_LEN = 140
MAX_GROUP_LEN = 24
MAX_NOTE_LEN = 240
MAX_ASSIGNEE_TITLE_LEN = 80
MAX_REPORT_MSG_LEN = 300
MAX_AUTHOR_LEN = 48
MAX_VERIFY_CMD_LEN = 500
MAX_VERIFY_SUMMARY_LEN = 240
DEFAULT_MAX_RETRIES = 3
MIN_MAX_RETRIES = 1
MAX_MAX_RETRIES = 10
MAX_REPORTS_PER_ITEM = 15
MAX_EVENTS = 80
MAX_SYNC_BATCH = 50
LOCK_TIMEOUT_SEC = 5.0
STALE_LOCK_SEC = 15.0
REAP_STALE_SEC = 10.0
VALID_PRIORITIES = ('high', 'normal', 'low')
VALID_SOURCES = ('manual', 'ai')
VALID_STATUSES = ('todo', 'in_progress', 'review', 'blocked', 'done')
VALID_TIERS = ('auto', 'verify', 'human')
VALID_EVENT_TYPES = ('dispatch', 'report', 'assign', 'status', 'coordinator', 'note', 'verify', 'accept', 'delete', 'restore', 'purge')
STATUS_LABELS = {
    'todo': '待分配',
    'in_progress': '进行中',
    'review': '待验收',
    'blocked': '阻塞',
    'done': '已完成',
}
TIER_LABELS = {
    'auto': '⚡自主',
    'verify': '🛡验真',
    'human': '👤拍板',
}
SENSITIVE_TEXT_RE = re.compile(
    r'(?<![A-Za-z0-9_])((?:Bearer|Basic)\s+[^\s\'",;]+|sk-(?:cpa-|vm-|proj-|ant-|or-)?[A-Za-z0-9_-]{8,}|'
    r'gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|'
    r'AIza[0-9A-Za-z_-]{20,}|x-antigravity-csrf-token[\'"]?\s*[:=]\s*(?:\'[^\']+\'|"[^"]+"|[^\s\'",;}\]]+)|'
    r'(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)[\'"]?\s*[=:]\s*'
    r'(?:\'[^\']+\'|"[^"]+"|(?:(?:Bearer|Basic|Token)\s+)?[^\s\'";&,}\]]+))',
    re.I,
)
PRIORITY_RANK = {'high': 0, 'normal': 1, 'low': 2}
GUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', re.I)
DATE_RE = re.compile(r'^(\d{4})-(\d{2})-(\d{2})$', re.ASCII)
LS_ADDR_RE = re.compile(r'^(?:http://)?(127\.0\.0\.1|localhost|\[::1\]):(\d+)$', re.I)
ASCII_TOKEN_RE = re.compile(r'^[\x21-\x7e]+$')
SAFE_MODEL_RE = re.compile(r'^[a-z0-9._:/-]{1,80}$', re.I)
MAX_RPC_BYTES = 1024 * 1024
DEFAULT_INSTALLED_CLI = '~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py'


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, 'Redirects are disabled for local loopback RPC', headers, fp)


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


def _normalize_tier(raw, *, strict=False):
    if raw is None or raw == '':
        return None
    if isinstance(raw, str):
        val = raw.strip().lower()
        if not val or val in ('none', 'clear'):
            return None
        if val in VALID_TIERS:
            return val
    if strict:
        raise RuntimeError('Invalid todo tier (use auto, verify, human, or none)')
    return None


def _normalize_max_retries(raw, *, fallback=DEFAULT_MAX_RETRIES, strict=False):
    if raw is None or raw == '':
        return fallback
    if type(raw) is int and MIN_MAX_RETRIES <= raw <= MAX_MAX_RETRIES:
        return raw
    if isinstance(raw, str) and raw.strip().isdigit():
        val = int(raw.strip())
        if MIN_MAX_RETRIES <= val <= MAX_MAX_RETRIES:
            return val
    if strict:
        raise RuntimeError(f'Invalid max retries (must be {MIN_MAX_RETRIES}..{MAX_MAX_RETRIES})')
    return fallback


def _redact_verify_text(raw, max_len=MAX_VERIFY_SUMMARY_LEN):
    if not isinstance(raw, str) or not raw:
        return ''
    text = SENSITIVE_TEXT_RE.sub('[REDACTED]', raw)
    csrf = (os.environ.get('ANTIGRAVITY_CSRF_TOKEN') or '').strip()
    if csrf and len(csrf) >= 6:
        text = text.replace(csrf, '[REDACTED]')
    return _clean_text(text, max_len)


def _sanitize_last_verify(raw, fallback_iso):
    if not isinstance(raw, dict):
        return None
    ok = bool(raw.get('ok'))
    ec = raw.get('exitCode')
    exit_code = ec if type(ec) is int else (0 if ok else 1)
    summary = _redact_verify_text(raw.get('summary', ''), MAX_VERIFY_SUMMARY_LEN)
    at = raw.get('at') if isinstance(raw.get('at'), str) else fallback_iso
    return {
        'ok': ok,
        'exitCode': exit_code,
        'summary': summary,
        'at': at,
    }


def _clean_verify_env():
    cleaned = {}
    for k, v in os.environ.items():
        if re.match(r'^ANTIGRAVITY_(?:CSRF_TOKEN|LS_ADDRESS|SIDECAR_)', k, re.I):
            continue
        cleaned[k] = v
    return cleaned


def _execute_verify_cmd(cmd_str: str, timeout_sec: int = 60, cwd: str = None):
    clean_cmd = _clean_text(cmd_str, MAX_VERIFY_CMD_LEN)
    if not clean_cmd:
        raise RuntimeError('Verification command is empty')
    cap_timeout = max(1, min(600, int(timeout_sec or 60)))
    use_pg = os.name != 'nt'
    proc = subprocess.Popen(
        clean_cmd,
        shell=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding='utf-8',
        errors='replace',
        env=_clean_verify_env(),
        cwd=cwd or None,
        start_new_session=use_pg,
    )
    try:
        out, err = proc.communicate(timeout=cap_timeout)
    except subprocess.TimeoutExpired:
        if use_pg:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
        else:
            proc.kill()
        try:
            proc.communicate(timeout=2)
        except Exception:
            pass
        return False, 124, f'Verification timed out after {cap_timeout}s'

    combined_lines = [ln.strip() for ln in ((err or '') + '\n' + (out or '')).splitlines() if ln.strip()]
    tail = ' | '.join(combined_lines[-3:]) if combined_lines else f'exit {proc.returncode}'
    return proc.returncode == 0, int(proc.returncode), _redact_verify_text(tail, MAX_VERIFY_SUMMARY_LEN)


_INVALID_DATE = object()


def _local_today():
    return datetime.now().astimezone().date()


def _local_today_str():
    return _local_today().isoformat()


def _parse_due_date(raw, today=None):
    """Returns 'YYYY-MM-DD', None (cleared/empty), or _INVALID_DATE."""
    if raw is None or raw == '':
        return None
    if not isinstance(raw, str):
        return _INVALID_DATE
    text = raw.strip().lower()
    if not text or text in ('none', 'clear'):
        return None
    base = today if today is not None else _local_today()
    if text == 'today':
        return base.isoformat()
    if text == 'tomorrow':
        return (base + timedelta(days=1)).isoformat()
    rel = re.match(r'^\+(\d{1,3})d$', text)
    if rel:
        return (base + timedelta(days=int(rel.group(1)))).isoformat()
    m = DATE_RE.match(text)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if 2000 <= y <= 2100:
            try:
                return date(y, mo, d).isoformat()
            except ValueError:
                return _INVALID_DATE
    return _INVALID_DATE


def _normalize_due_date(raw, today=None, *, strict=False):
    parsed = _parse_due_date(raw, today=today)
    if parsed is _INVALID_DATE:
        if strict:
            raise RuntimeError('Invalid due date (use YYYY-MM-DD, today, tomorrow, +Nd, or none)')
        return None
    return parsed


def _overdue_days(due_str, today=None):
    if not isinstance(due_str, str) or not DATE_RE.match(due_str):
        return 0
    base = today if today is not None else _local_today()
    try:
        due_d = date.fromisoformat(due_str)
    except ValueError:
        return 0
    diff = (base - due_d).days
    return diff if diff > 0 else 0


def _week_bounds(anchor=None):
    base = anchor if anchor is not None else _local_today()
    monday = base - timedelta(days=base.weekday())
    sunday = monday + timedelta(days=6)
    return monday.isoformat(), sunday.isoformat()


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


def _ts(val):
    if not isinstance(val, str):
        return 0.0
    try:
        return datetime.fromisoformat(val.replace('Z', '+00:00')).timestamp()
    except ValueError:
        return 0.0


def _sort_items(items):
    return sorted(
        items,
        key=lambda x: (
            1 if x.get('done') else 0,
            PRIORITY_RANK.get(x.get('priority'), 1) if not x.get('done') else 0,
            -_ts(x.get('completedAt') or x.get('updatedAt')) if x.get('done') else -_ts(x.get('updatedAt')),
            str(x.get('id', '')),
        ),
    )


def _sort_trash_items(trash):
    return sorted(
        trash,
        key=lambda x: (-_ts(x.get('deletedAt') or x.get('updatedAt')), str(x.get('id', ''))),
    )


def _empty_coordinator():
    return {'conversationId': None, 'title': '', 'updatedAt': None}


def _empty_doc():
    return {
        'schema': SCHEMA_VERSION,
        'revision': 0,
        'updatedAt': None,
        'coordinator': _empty_coordinator(),
        'items': [],
        'trash': [],
        'events': [],
    }


def _sanitize_coordinator(raw):
    if not isinstance(raw, dict):
        return _empty_coordinator()
    cid = _normalize_conv_id(raw.get('conversationId'))
    if not cid:
        return _empty_coordinator()
    return {
        'conversationId': cid,
        'title': _clean_text(raw.get('title', ''), MAX_ASSIGNEE_TITLE_LEN),
        'updatedAt': raw.get('updatedAt') if isinstance(raw.get('updatedAt'), str) else None,
    }


def _sanitize_report(raw, fallback_iso):
    if not isinstance(raw, dict):
        return None
    message = _clean_text(raw.get('message', ''), MAX_REPORT_MSG_LEN)
    if not message:
        return None
    rid = raw.get('id')
    if not isinstance(rid, str) or not re.match(r'^[a-zA-Z0-9_-]{4,64}$', rid.strip()):
        rid = uuid.uuid4().hex[:8]
    else:
        rid = rid.strip()
    status = raw.get('status') if raw.get('status') in VALID_STATUSES else None
    return {
        'id': rid,
        'at': raw.get('at') if isinstance(raw.get('at'), str) else fallback_iso,
        'status': status,
        'conversationId': _normalize_conv_id(raw.get('conversationId')),
        'author': _clean_text(raw.get('author', ''), MAX_AUTHOR_LEN),
        'message': message,
    }


def _sanitize_event(raw, fallback_iso):
    if not isinstance(raw, dict):
        return None
    etype = raw.get('type') if raw.get('type') in VALID_EVENT_TYPES else 'note'
    eid = raw.get('id')
    if not isinstance(eid, str) or not re.match(r'^[a-zA-Z0-9_-]{4,64}$', eid.strip()):
        eid = uuid.uuid4().hex[:8]
    else:
        eid = eid.strip()
    tid = raw.get('todoId')
    todo_id = tid.strip() if isinstance(tid, str) and re.match(r'^[a-zA-Z0-9_-]{4,64}$', tid.strip()) else None
    return {
        'id': eid,
        'type': etype,
        'todoId': todo_id,
        'todoTitle': _clean_text(raw.get('todoTitle', ''), MAX_TITLE_LEN),
        'fromConversationId': _normalize_conv_id(raw.get('fromConversationId')),
        'toConversationId': _normalize_conv_id(raw.get('toConversationId')),
        'toTitle': _clean_text(raw.get('toTitle', ''), MAX_ASSIGNEE_TITLE_LEN),
        'status': raw.get('status') if raw.get('status') in VALID_STATUSES else None,
        'message': _clean_text(raw.get('message', ''), MAX_REPORT_MSG_LEN),
        'at': raw.get('at') if isinstance(raw.get('at'), str) else fallback_iso,
    }


def _push_event(doc, now_iso, **kwargs):
    events = doc.setdefault('events', [])
    ev = _sanitize_event({'id': uuid.uuid4().hex[:8], 'at': now_iso, **kwargs}, now_iso)
    if ev is not None:
        events.insert(0, ev)
        del events[MAX_EVENTS:]


def _sanitize_item_dict(entry, now_iso, seen):
    if not isinstance(entry, dict):
        return None
    title = _clean_text(entry.get('title', ''), MAX_TITLE_LEN)
    if not title:
        return None
    item_id = entry.get('id')
    if not isinstance(item_id, str) or not re.match(r'^[a-zA-Z0-9_-]{4,64}$', item_id.strip()):
        item_id = uuid.uuid4().hex[:8]
    else:
        item_id = item_id.strip()
    if item_id in seen:
        item_id = uuid.uuid4().hex[:8]
    seen.add(item_id)
    raw_status = entry.get('status') if entry.get('status') in VALID_STATUSES else None
    done = (raw_status == 'done') if raw_status is not None else (entry.get('done') is True)
    status = 'done' if done else (raw_status or 'todo')
    created = entry.get('createdAt') if isinstance(entry.get('createdAt'), str) else now_iso
    updated = entry.get('updatedAt') if isinstance(entry.get('updatedAt'), str) else created
    completed = (entry.get('completedAt') if isinstance(entry.get('completedAt'), str) else updated) if done else None
    assignee_id = _normalize_conv_id(entry.get('assigneeConversationId'))
    assignee_title = _clean_text(entry.get('assigneeTitle', ''), MAX_ASSIGNEE_TITLE_LEN) if assignee_id else ''
    dispatched_at = entry.get('dispatchedAt') if isinstance(entry.get('dispatchedAt'), str) else None
    dcount = entry.get('dispatchCount')
    dispatch_count = dcount if type(dcount) is int and dcount >= 0 else 0
    tier = _normalize_tier(entry.get('tier'))
    verify_cmd = _clean_text(entry.get('verifyCmd', ''), MAX_VERIFY_CMD_LEN)
    max_retries = _normalize_max_retries(entry.get('maxRetries'))
    rcount = entry.get('retryCount')
    retry_count = min(100, rcount) if type(rcount) is int and rcount >= 0 else 0
    last_verify = _sanitize_last_verify(entry.get('lastVerify'), updated)
    reports = []
    if isinstance(entry.get('reports'), list):
        for r in entry['reports']:
            clean_r = _sanitize_report(r, updated)
            if clean_r:
                reports.append(clean_r)
            if len(reports) >= MAX_REPORTS_PER_ITEM:
                break
    return {
        'id': item_id,
        'title': title,
        'done': done,
        'status': status,
        'priority': entry.get('priority') if entry.get('priority') in VALID_PRIORITIES else 'normal',
        'tier': tier,
        'verifyCmd': verify_cmd,
        'maxRetries': max_retries,
        'retryCount': retry_count,
        'lastVerify': last_verify,
        'group': _clean_text(entry.get('group', ''), MAX_GROUP_LEN),
        'note': _clean_text(entry.get('note', ''), MAX_NOTE_LEN),
        'dueDate': _normalize_due_date(entry.get('dueDate')),
        'source': entry.get('source') if entry.get('source') in VALID_SOURCES else 'manual',
        'conversationId': _normalize_conv_id(entry.get('conversationId')),
        'assigneeConversationId': assignee_id,
        'assigneeTitle': assignee_title,
        'dispatchedAt': dispatched_at,
        'dispatchCount': dispatch_count,
        'reports': reports,
        'createdAt': created,
        'updatedAt': updated,
        'completedAt': completed,
    }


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
        clean_item = _sanitize_item_dict(entry, now_iso, seen)
        if not clean_item:
            continue
        items.append(clean_item)
        if len(items) >= MAX_ITEMS:
            break
    trash = []
    if isinstance(raw.get('trash'), list):
        seen_trash = set()
        for entry in raw['trash']:
            clean_t = _sanitize_item_dict(entry, now_iso, seen_trash)
            if not clean_t:
                continue
            clean_t['deletedAt'] = entry.get('deletedAt') if isinstance(entry.get('deletedAt'), str) else now_iso
            trash.append(clean_t)
            if len(trash) >= MAX_TRASH_ITEMS:
                break
    events = []
    if isinstance(raw.get('events'), list):
        for ev in raw['events']:
            clean_ev = _sanitize_event(ev, now_iso)
            if clean_ev:
                events.append(clean_ev)
            if len(events) >= MAX_EVENTS:
                break
    rev = raw.get('revision')
    return {
        'schema': SCHEMA_VERSION,
        'revision': rev if type(rev) is int and rev >= 0 else 0,
        'updatedAt': raw.get('updatedAt') if isinstance(raw.get('updatedAt'), str) else None,
        'coordinator': _sanitize_coordinator(raw.get('coordinator')),
        'items': _sort_items(items),
        'trash': _sort_trash_items(trash),
        'events': events,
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
    doc['trash'] = _sort_trash_items(doc.get('trash') or [])[:MAX_TRASH_ITEMS]
    _write_doc_atomic(path, doc)
    return doc


def _can_reopen(doc):
    return sum(not item['done'] for item in doc['items']) < MAX_ACTIVE_ITEMS


def _check_reopen(doc, item, status):
    if item['done'] and status != 'done' and not _can_reopen(doc):
        raise RuntimeError(f'Todo list is full ({MAX_ACTIVE_ITEMS} active items max)')


def _ensure_capacity_for_new_item(doc, is_new_active=True):
    if is_new_active:
        active_count = sum(1 for x in doc['items'] if not x.get('done'))
        if active_count >= MAX_ACTIVE_ITEMS:
            raise RuntimeError(f'Todo list is full ({MAX_ACTIVE_ITEMS} active items max)')
    while len(doc['items']) >= MAX_ITEMS:
        done_candidates = [
            (i, _ts(x.get('completedAt') or x.get('updatedAt') or x.get('createdAt') or ''))
            for i, x in enumerate(doc['items'])
            if x.get('done')
        ]
        if not done_candidates:
            raise RuntimeError(f'Todo list is full ({MAX_ACTIVE_ITEMS} active items max)')
        oldest_idx = min(done_candidates, key=lambda pair: pair[1])[0]
        doc['items'].pop(oldest_idx)


# --- Antigravity Local ConversationService & agentapi Helpers ---

def _ls_endpoint():
    raw_addr = (os.environ.get('ANTIGRAVITY_LS_ADDRESS') or '').strip()
    csrf = (os.environ.get('ANTIGRAVITY_CSRF_TOKEN') or '').strip()
    if not raw_addr or not csrf:
        raise RuntimeError('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in environment')
    if not ASCII_TOKEN_RE.match(csrf):
        raise RuntimeError('Invalid ANTIGRAVITY_CSRF_TOKEN format')
    m = LS_ADDR_RE.match(raw_addr)
    if not m:
        raise RuntimeError('ANTIGRAVITY_LS_ADDRESS must be a loopback host:port')
    host = m.group(1)
    port = int(m.group(2))
    if port < 1 or port > 65535:
        raise RuntimeError('Invalid ANTIGRAVITY_LS_ADDRESS port')
    return f'http://{host}:{port}', csrf


def _call_conversation_service(method: str, body: dict):
    base_url, csrf = _ls_endpoint()
    url = f'{base_url}/product.v1.ConversationService/{method}'
    data = json.dumps(body).encode('utf-8')
    req = urllib.request.Request(
        url,
        data=data,
        method='POST',
        headers={
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': csrf,
        },
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    try:
        with opener.open(req, timeout=15) as resp:
            raw = resp.read(MAX_RPC_BYTES + 1)
            if len(raw) > MAX_RPC_BYTES:
                raise RuntimeError(f'ConversationService/{method} response exceeded size limit')
            text = raw.decode('utf-8', errors='replace')
            return json.loads(text) if text.strip() else {}
    except urllib.error.HTTPError as err:
        raise RuntimeError(f'ConversationService/{method} failed with HTTP {err.code}') from None
    except urllib.error.URLError as err:
        raise RuntimeError(f'ConversationService/{method} unreachable: {err.reason}') from None


def _conv_title(conv: dict):
    if not isinstance(conv, dict):
        return ''
    ann = conv.get('annotations') or {}
    st = conv.get('state') or {}
    title = _clean_text(ann.get('title') or '', MAX_ASSIGNEE_TITLE_LEN)
    if title:
        return title
    summary = _clean_text(st.get('summary') or '', MAX_ASSIGNEE_TITLE_LEN)
    if summary:
        return summary
    cid = _normalize_conv_id(conv.get('id'))
    return cid[:8] if cid else ''


def _try_resolve_conv_meta(conv_id: str):
    if not conv_id:
        return {'title': '', 'projectId': ''}
    try:
        conv = _call_conversation_service('GetConversation', {'conversationId': conv_id})
        meta = conv.get('metadata') if isinstance(conv, dict) else None
        pid = _clean_text((meta or {}).get('projectId') or '', 80)
        return {'title': _conv_title(conv), 'projectId': pid}
    except RuntimeError:
        return {'title': '', 'projectId': ''}


def _try_resolve_conv_title(conv_id: str):
    return _try_resolve_conv_meta(conv_id)['title']


def _send_agentapi_message(recipient_id: str, content: str, title: str = '', project_id: str = ''):
    cid = _normalize_conv_id(recipient_id)
    if not cid:
        raise RuntimeError('Invalid conversation ID')
    base_url, csrf = _ls_endpoint()
    ls_host_port = base_url.removeprefix('http://')
    resolved_project = (project_id or '').strip()
    if not resolved_project or resolved_project == 'outside-of-project':
        resolved_project = _try_resolve_conv_meta(cid).get('projectId', '')
    exe = (os.environ.get('ANTIGRAVITY_AGENTAPI_EXE') or '').strip()
    if exe:
        cmd = [exe, 'agentapi', 'send-message']
    else:
        cmd = ['agentapi', 'send-message']
    clean_title = _clean_text(title, 80) if title else ''
    if clean_title:
        cmd.append(f'--title={clean_title}')
    cmd.extend(['--', cid, content])
    child_env = {**os.environ, 'ANTIGRAVITY_LS_ADDRESS': ls_host_port, 'ANTIGRAVITY_CSRF_TOKEN': csrf}
    if resolved_project and resolved_project != 'outside-of-project':
        child_env['ANTIGRAVITY_PROJECT_ID'] = resolved_project
    else:
        child_env.pop('ANTIGRAVITY_PROJECT_ID', None)
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20, shell=False, env=child_env)
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or '').strip()[:200]
        raise RuntimeError(f'agentapi send-message failed: {err or f"exit {proc.returncode}"}')
    return proc.stdout.strip()


def _build_dispatch_brief(item: dict, instruction: str = '', coordinator: dict = None):
    tier_str = f" | 分级：{TIER_LABELS[item['tier']]}" if item.get('tier') in TIER_LABELS else ''
    lines = [
        f"[黑板派发][{item['id']}] {item['title']}",
        f"优先级：{item.get('priority', 'normal')}" + (f" | 分组：{item['group']}" if item.get('group') else '') + tier_str,
    ]
    if item.get('dueDate'):
        ov = 0 if item.get('done') else _overdue_days(item['dueDate'])
        lines.append(f"计划日期：{item['dueDate']}" + (f"（⚠️ 已延期 {ov} 天）" if ov > 0 else ''))
    if item.get('note'):
        lines.append(f"任务说明：{item['note']}")
    if item.get('verifyCmd'):
        max_r = item.get('maxRetries') or DEFAULT_MAX_RETRIES
        lines.append(f"自动验真门禁：{item['verifyCmd']}（回报 done 时自动执行，连续失败 {max_r} 次自动熔断转 blocked）")
    if instruction:
        lines.append(f"总控补充指令：{instruction}")
    coord = coordinator or {}
    if coord.get('conversationId'):
        coord_label = coord.get('title') or coord['conversationId'][:8]
        lines.append(f"总控对话：{coord_label} ({coord['conversationId']})")
    lines.append('')
    lines.append('执行完成后请直接运行下方命令回报共享黑板并通知总控：')
    lines.append(f"python3 {DEFAULT_INSTALLED_CLI} report {item['id']} --status done --message \"<简短结果>\" --notify-coordinator")
    if item.get('tier') == 'human':
        lines.append('注：本任务为【👤拍板】级，验真通过后将自动进入待验收（review），由总控/人类拍板归档。')
    else:
        lines.append('如遇卡点或待总控验收，可将 --status 改为 blocked 或 review。')
    return '\n'.join(lines)


# --- Subcommands ---

def cmd_list(path: Path, args):
    doc = _read_doc(path)
    today_d = _local_today()
    today_s = today_d.isoformat()
    items = doc['items']
    if args.done:
        items = [x for x in items if x['done']]
    elif not args.all and args.status != 'done':
        items = [x for x in items if not x['done']]
    if args.group:
        items = [x for x in items if x.get('group') == args.group.strip()]
    if args.status:
        items = [x for x in items if x.get('status') == args.status]
    if args.assignee:
        want = _normalize_conv_id(args.assignee)
        if not want:
            raise RuntimeError('Invalid conversation ID')
        items = [x for x in items if x.get('assigneeConversationId') == want]
    if args.overdue:
        items = sorted(
            [x for x in items if not x['done'] and x.get('dueDate') and x['dueDate'] < today_s],
            key=lambda x: (x['dueDate'], PRIORITY_RANK.get(x.get('priority'), 1), str(x.get('id', ''))),
        )
    if args.unscheduled:
        items = [x for x in items if not x.get('dueDate')]
    if args.date:
        target_date = _normalize_due_date(args.date, today=today_d, strict=True)
        if target_date is None:
            items = [x for x in items if not x.get('dueDate')]
        else:
            items = [x for x in items if x.get('dueDate') == target_date]
    if args.week:
        mon_s, sun_s = _week_bounds(today_d)
        items = [x for x in items if x.get('dueDate') and mon_s <= x['dueDate'] <= sun_s]
    overdue_count = sum(1 for x in doc['items'] if not x['done'] and x.get('dueDate') and x['dueDate'] < today_s)
    today_active = sum(1 for x in doc['items'] if not x['done'] and x.get('dueDate') == today_s)
    today_done = sum(1 for x in doc['items'] if x['done'] and x.get('dueDate') == today_s)
    unscheduled_count = sum(1 for x in doc['items'] if not x['done'] and not x.get('dueDate'))
    if args.as_json:
        print(json.dumps({
            'file': str(path),
            'revision': doc['revision'],
            'today': today_s,
            'coordinator': doc['coordinator'],
            'activeCount': sum(1 for x in doc['items'] if not x['done']),
            'doneCount': sum(1 for x in doc['items'] if x['done']),
            'trashCount': len(doc.get('trash') or []),
            'overdueCount': overdue_count,
            'todayActiveCount': today_active,
            'todayDoneCount': today_done,
            'unscheduledCount': unscheduled_count,
            'items': items,
        }, ensure_ascii=False, indent=2))
        return 0
    if not items:
        print('暂无待办事项。')
        return 0
    for item in items:
        mark = '✓' if item['done'] else '○'
        due_tag = ''
        if item.get('dueDate'):
            if not item['done'] and item['dueDate'] < today_s:
                due_tag = f"[⚠️延期{_overdue_days(item['dueDate'], today_d)}天/{item['dueDate']}]"
            elif item['dueDate'] == today_s:
                due_tag = '[今天]'
            else:
                due_tag = f"[{item['dueDate']}]"
        st = f"[{STATUS_LABELS.get(item.get('status', 'todo'), item.get('status', 'todo'))}]" if item.get('status') not in (None, 'todo', 'done') else ''
        prio = '[高]' if item['priority'] == 'high' else ('[低]' if item['priority'] == 'low' else '')
        tier_tag = f"[{TIER_LABELS[item['tier']]}]" if item.get('tier') in TIER_LABELS else ''
        lv = item.get('lastVerify')
        v_tag = ('[✓已验]' if lv.get('ok') else f"[✗验真{item.get('retryCount', 0)}/{item.get('maxRetries', 3)}]") if isinstance(lv, dict) else ''
        grp = f"#{item['group']}" if item.get('group') else ''
        who = f"@{item['assigneeTitle'] or item['assigneeConversationId'][:8]}" if item.get('assigneeConversationId') else ''
        src = '[AI]' if item.get('source') == 'ai' else ''
        meta = ' '.join(p for p in (due_tag, st, prio, tier_tag, v_tag, grp, who, src) if p)
        suffix = f'  ({meta})' if meta else ''
        print(f"{mark} {item['id']}  {item['title']}{suffix}")
    return 0


def cmd_board(path: Path, args):
    doc = _read_doc(path)
    today_d = _local_today()
    today_s = today_d.isoformat()
    items = doc['items'] if args.all else [x for x in doc['items'] if not x['done']]
    counts = {s: sum(1 for x in doc['items'] if x.get('status', 'done' if x['done'] else 'todo') == s) for s in VALID_STATUSES}
    overdue_items = sorted(
        [x for x in doc['items'] if not x['done'] and x.get('dueDate') and x['dueDate'] < today_s],
        key=lambda x: (x['dueDate'], PRIORITY_RANK.get(x.get('priority'), 1), str(x.get('id', ''))),
    )
    today_active = sum(1 for x in doc['items'] if not x['done'] and x.get('dueDate') == today_s)
    today_done = sum(1 for x in doc['items'] if x['done'] and x.get('dueDate') == today_s)
    unscheduled_count = sum(1 for x in doc['items'] if not x['done'] and not x.get('dueDate'))
    if args.as_json:
        print(json.dumps({
            'file': str(path),
            'revision': doc['revision'],
            'updatedAt': doc['updatedAt'],
            'today': today_s,
            'coordinator': doc['coordinator'],
            'statusCounts': counts,
            'trashCount': len(doc.get('trash') or []),
            'overdueCount': len(overdue_items),
            'todayActiveCount': today_active,
            'todayDoneCount': today_done,
            'unscheduledCount': unscheduled_count,
            'items': items,
            'trash': doc.get('trash') or [],
            'events': doc['events'][:20],
        }, ensure_ascii=False, indent=2))
        return 0
    coord = doc['coordinator']
    coord_text = f"{coord['title'] or coord['conversationId'][:8]} ({coord['conversationId']})" if coord.get('conversationId') else '未设置'
    print(f"=== Antigravity Pulse 共享黑板 ===")
    print(f"总控对话：{coord_text}")
    print(f"日程({today_s})：⚠️ 已延期 {len(overdue_items)} · 今日 {today_done}/{today_active + today_done} · 未排期 {unscheduled_count}")
    print(f"统计：待分配 {counts['todo']} · 进行中 {counts['in_progress']} · 待验收 {counts['review']} · 阻塞 {counts['blocked']} · 已完成 {counts['done']}")
    if not items:
        print('当前没有任务。')
    else:
        overdue_ids = {x['id'] for x in overdue_items}
        if overdue_items:
            print(f"⚠️ 已延期任务（{len(overdue_items)} 项，请优先处理或改期）：")
            for item in overdue_items:
                ov = _overdue_days(item['dueDate'], today_d)
                st = STATUS_LABELS.get(item.get('status', 'todo'), '待分配')
                prio = '高优' if item['priority'] == 'high' else ('低优' if item['priority'] == 'low' else '普通')
                who = f" -> {item['assigneeTitle'] or item['assigneeConversationId'][:8]} ({item['assigneeConversationId'][:8]})" if item.get('assigneeConversationId') else ' -> 未指派'
                print(f"- [延期{ov}天 · {item['dueDate']}] [{item['id']}] [{st}/{prio}] {item['title']}{who}")
                if item.get('reports'):
                    print(f"    最新汇报: {item['reports'][0]['message']}")
        rest = [x for x in items if x['id'] not in overdue_ids]
        for item in rest:
            st = STATUS_LABELS.get(item.get('status', 'todo'), '待分配')
            prio = '高优' if item['priority'] == 'high' else ('低优' if item['priority'] == 'low' else '普通')
            due = f"[今天] " if item.get('dueDate') == today_s else (f"[{item['dueDate']}] " if item.get('dueDate') else '')
            who = f" -> {item['assigneeTitle'] or item['assigneeConversationId'][:8]} ({item['assigneeConversationId'][:8]})" if item.get('assigneeConversationId') else ' -> 未指派'
            print(f"- {due}[{item['id']}] [{st}/{prio}] {item['title']}{who}")
            if item.get('reports'):
                latest = item['reports'][0]
                print(f"    最新汇报: {latest['message']}")
    return 0


def cmd_conversations(args):
    data = _call_conversation_service('ListConversations', {
        'pageSize': max(1, min(100, args.limit)),
        'includeArchived': bool(args.include_archived),
    })
    raw_convs = data.get('conversations') or []
    convs = []
    search = (args.search or '').strip().lower()
    for c in raw_convs:
        cid = _normalize_conv_id(c.get('id'))
        if not cid:
            continue
        title = _conv_title(c)
        st = c.get('state') or {}
        meta = c.get('metadata') or {}
        ann = c.get('annotations') or {}
        run_state = st.get('runState') or 'RUN_STATE_IDLE'
        row = {
            'id': cid,
            'title': title,
            'summary': _clean_text(st.get('summary') or '', 120),
            'runState': run_state,
            'running': run_state == 'RUN_STATE_RUNNING',
            'projectId': meta.get('projectId') or '',
            'pinned': bool(ann.get('pinned')),
            'updateTime': st.get('updateTime') or '',
        }
        if search and search not in title.lower() and search not in row['summary'].lower() and search not in cid:
            continue
        convs.append(row)
    if args.as_json:
        print(json.dumps({'conversations': convs}, ensure_ascii=False, indent=2))
        return 0
    if not convs:
        print('未找到匹配的对话。')
        return 0
    for c in convs:
        dot = '●运行中' if c['running'] else '○空闲'
        print(f"{dot}  {c['id']}  {c['title']}")
    return 0


def cmd_coordinator(path: Path, args):
    action = args.coord_action or 'show'
    if action == 'show':
        doc = _read_doc(path)
        coord = doc['coordinator']
        if args.as_json:
            print(json.dumps({'coordinator': coord}, ensure_ascii=False, indent=2))
        elif coord.get('conversationId'):
            print(f"总控对话：{coord['title'] or coord['conversationId'][:8]} ({coord['conversationId']})")
        else:
            print('尚未设置总控对话。')
        return 0
    if action == 'clear':
        with _file_lock(path):
            doc = _read_doc(path)
            now_iso = _now_iso()
            doc['coordinator'] = _empty_coordinator()
            _push_event(doc, now_iso, type='coordinator', message='Cleared coordinator')
            _bump_and_save(path, doc)
        if args.as_json:
            print(json.dumps({'coordinator': doc['coordinator']}, ensure_ascii=False))
        else:
            print('已清除总控对话设置。')
        return 0
    raw_id = os.environ.get('ANTIGRAVITY_CONVERSATION_ID', '') if args.current else (args.conversation_id or '')
    cid = _normalize_conv_id(raw_id)
    if not cid:
        raise RuntimeError('Invalid conversation ID (pass a GUID or --current inside an Antigravity conversation)')
    title = _clean_text(args.title or '', MAX_ASSIGNEE_TITLE_LEN) or _try_resolve_conv_title(cid)
    with _file_lock(path):
        doc = _read_doc(path)
        now_iso = _now_iso()
        doc['coordinator'] = {'conversationId': cid, 'title': title, 'updatedAt': now_iso}
        _push_event(doc, now_iso, type='coordinator', toConversationId=cid, toTitle=title, message=f"Set coordinator: {title or cid[:8]}")
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'coordinator': doc['coordinator']}, ensure_ascii=False))
    else:
        print(f"已将总控对话设为：{title or cid[:8]} ({cid})")
    return 0


def cmd_add(path: Path, args):
    title = _clean_text(args.title, MAX_TITLE_LEN)
    if not title:
        raise RuntimeError('Todo title is required')
    group = _clean_text(args.group or '', MAX_GROUP_LEN)
    note = _clean_text(args.note or '', MAX_NOTE_LEN)
    due_date = _normalize_due_date(args.due, strict=True) if args.due is not None else None
    tier = _normalize_tier(args.tier, strict=True) if args.tier is not None else None
    verify_cmd = _clean_text(args.verify_cmd or '', MAX_VERIFY_CMD_LEN) if args.verify_cmd is not None else ''
    max_retries = _normalize_max_retries(args.max_retries, strict=True) if args.max_retries is not None else DEFAULT_MAX_RETRIES
    conv_id = _normalize_conv_id(args.conversation_id) or _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    assignee_id = _normalize_conv_id(args.assignee) if args.assignee else None
    if args.assignee and not assignee_id:
        raise RuntimeError('Invalid conversation ID')
    assignee_title = _clean_text(args.assignee_title or '', MAX_ASSIGNEE_TITLE_LEN) if assignee_id else ''
    if assignee_id and not assignee_title:
        assignee_title = _try_resolve_conv_title(assignee_id)
    status = args.status if args.status in VALID_STATUSES else 'todo'
    done = status == 'done'
    if done and tier == 'verify' and not verify_cmd:
        raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
    with _file_lock(path):
        doc = _read_doc(path)
        now_iso = _now_iso()
        existing = next((x for x in doc['items'] if _norm_title(x['title']) == _norm_title(title) and not x['done']), None)
        if existing and args.dedupe:
            if args.priority:
                existing['priority'] = args.priority
            if args.tier is not None:
                existing['tier'] = tier
            if args.verify_cmd is not None and existing.get('verifyCmd', '') != verify_cmd:
                existing['verifyCmd'] = verify_cmd
                existing['retryCount'] = 0
                existing['lastVerify'] = None
            if args.max_retries is not None:
                existing['maxRetries'] = max_retries
            if group:
                existing['group'] = group
            if note:
                existing['note'] = note
            if args.due is not None:
                existing['dueDate'] = due_date
            if assignee_id:
                same_assignee = existing.get('assigneeConversationId') == assignee_id
                existing['assigneeConversationId'] = assignee_id
                if assignee_title or not same_assignee:
                    existing['assigneeTitle'] = assignee_title
            if args.status in VALID_STATUSES:
                eff_tier = existing.get('tier')
                eff_vcmd = existing.get('verifyCmd', '')
                if done and eff_tier == 'verify' and not eff_vcmd:
                    raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
                existing['status'] = status
                existing['done'] = done
                existing['completedAt'] = now_iso if done else None
            existing['updatedAt'] = now_iso
            item = existing
            action = 'updated'
        else:
            _ensure_capacity_for_new_item(doc, is_new_active=not done)
            item = {
                'id': uuid.uuid4().hex[:8],
                'title': title,
                'done': done,
                'status': status,
                'priority': args.priority or 'normal',
                'tier': tier,
                'verifyCmd': verify_cmd,
                'maxRetries': max_retries,
                'retryCount': 0,
                'lastVerify': None,
                'group': group,
                'note': note,
                'dueDate': due_date,
                'source': args.source,
                'conversationId': conv_id,
                'assigneeConversationId': assignee_id,
                'assigneeTitle': assignee_title,
                'dispatchedAt': None,
                'dispatchCount': 0,
                'reports': [],
                'createdAt': now_iso,
                'updatedAt': now_iso,
                'completedAt': now_iso if done else None,
            }
            doc['items'].insert(0, item)
            if assignee_id:
                _push_event(doc, now_iso, type='assign', todoId=item['id'], todoTitle=title, fromConversationId=conv_id, toConversationId=assignee_id, toTitle=assignee_title, status=status, message=f"Assigned to {assignee_title or assignee_id[:8]}")
            action = 'added'
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'action': action, 'item': item}, ensure_ascii=False))
    else:
        due_text = f" ({item['dueDate']})" if item.get('dueDate') else ''
        print(f"{'已更新' if action == 'updated' else '已添加'} [{item['id']}] {item['title']}{due_text}")
    return 0


def cmd_reschedule(path: Path, args):
    if args.all_overdue and args.id:
        raise RuntimeError('Pass either a todo <id> or --all-overdue, not both')
    if not args.all_overdue and not args.id:
        raise RuntimeError('Pass a todo <id> or --all-overdue')
    today_d = _local_today()
    today_s = today_d.isoformat()
    if args.all_overdue:
        raw_due = args.due if args.due is not None else 'today'
        target_date = _normalize_due_date(raw_due, today=today_d, strict=True)
        if not target_date:
            raise RuntimeError('Target date for --all-overdue must be a valid date (not none)')
        moved = []
        with _file_lock(path):
            doc = _read_doc(path)
            now_iso = _now_iso()
            for item in doc['items']:
                if item['done'] or not item.get('dueDate') or item['dueDate'] >= today_s:
                    continue
                if item['dueDate'] != target_date:
                    item['dueDate'] = target_date
                    item['updatedAt'] = now_iso
                    moved.append(item['id'])
            if moved:
                _push_event(doc, now_iso, type='note', message=f'Rescheduled {len(moved)} overdue task(s) to {target_date}')
                _bump_and_save(path, doc)
        if args.as_json:
            print(json.dumps({'rescheduled': len(moved), 'dueDate': target_date, 'ids': moved}, ensure_ascii=False))
        else:
            print(f"已将 {len(moved)} 条延期任务改期至 {target_date}。")
        return 0
    if args.due is None:
        raise RuntimeError('Specify --due <YYYY-MM-DD|today|tomorrow|+Nd|none>')
    due_date = _normalize_due_date(args.due, today=today_d, strict=True)
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        if item.get('dueDate') != due_date:
            item['dueDate'] = due_date
            item['updatedAt'] = now_iso
            _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'item': item}, ensure_ascii=False))
    else:
        print(f"已改期 [{item['id']}] {item['title']} -> {due_date or '未排期'}")
    return 0


def cmd_assign(path: Path, args):
    if args.clear:
        assignee_id = None
        assignee_title = ''
    else:
        assignee_id = _normalize_conv_id(args.to)
        if not assignee_id:
            raise RuntimeError('Invalid conversation ID (pass --to <GUID> or --clear)')
        assignee_title = _clean_text(args.title or '', MAX_ASSIGNEE_TITLE_LEN) or _try_resolve_conv_title(assignee_id)
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        item['assigneeConversationId'] = assignee_id
        item['assigneeTitle'] = assignee_title
        if args.status in VALID_STATUSES:
            if args.status == 'done' and item.get('tier') == 'verify' and not item.get('verifyCmd'):
                raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
            _check_reopen(doc, item, args.status)
            item['status'] = args.status
            item['done'] = args.status == 'done'
            item['completedAt'] = now_iso if item['done'] else None
        item['updatedAt'] = now_iso
        _push_event(doc, now_iso, type='assign', todoId=item['id'], todoTitle=item['title'], fromConversationId=from_conv, toConversationId=assignee_id, toTitle=assignee_title, status=item['status'], message=f"Assigned to {assignee_title or assignee_id[:8]}" if assignee_id else 'Unassigned')
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'item': item}, ensure_ascii=False))
    else:
        target = f"{assignee_title or assignee_id[:8]} ({assignee_id})" if assignee_id else '未指派'
        print(f"已指派 [{item['id']}] {item['title']} -> {target}")
    return 0


def cmd_dispatch(path: Path, args):
    if not args.to and not args.new_title:
        raise RuntimeError('Specify either --to <conversation_id> or --new-title "<title>"')
    if args.to and args.new_title:
        raise RuntimeError('Pass only one of --to or --new-title')
    if not args.id and not args.title:
        raise RuntimeError('Pass an existing todo <id> or --title "<title>" to create and dispatch')

    # Validate all target/model/endpoint arguments BEFORE creating any todo on disk.
    due_date = _normalize_due_date(args.due, strict=True) if args.due is not None else None
    tier = _normalize_tier(args.tier, strict=True) if args.tier is not None else None
    verify_cmd = _clean_text(args.verify_cmd or '', MAX_VERIFY_CMD_LEN) if args.verify_cmd is not None else None
    max_retries = _normalize_max_retries(args.max_retries, strict=True) if args.max_retries is not None else None
    target_id = None
    new_title = ''
    model = (args.model or 'flash').strip()
    if args.to:
        target_id = _normalize_conv_id(args.to)
        if not target_id:
            raise RuntimeError('Invalid conversation ID')
    else:
        new_title = _clean_text(args.new_title, MAX_ASSIGNEE_TITLE_LEN)
        if not new_title:
            raise RuntimeError('New conversation title is required')
        if not SAFE_MODEL_RE.match(model):
            raise RuntimeError('Invalid model name')
    if not args.dry_run:
        _ls_endpoint()

    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    instruction = _clean_text(args.instruction or '', 1000)

    # Phase 1: load or create the todo item first so we have a stable ID for the brief.
    with _file_lock(path):
        doc = _read_doc(path)
        coordinator = doc['coordinator']
        if args.id:
            found = _find_by_id_or_prefix(doc['items'], args.id)
            if not args.dry_run:
                _check_reopen(doc, found, 'in_progress')
            item = dict(found)
            mutated = False
            if args.due is not None:
                item['dueDate'] = due_date
                if not args.dry_run and found.get('dueDate') != due_date:
                    found['dueDate'] = due_date
                    mutated = True
            if args.tier is not None:
                item['tier'] = tier
                if not args.dry_run and found.get('tier') != tier:
                    found['tier'] = tier
                    mutated = True
            if verify_cmd is not None:
                item['verifyCmd'] = verify_cmd
                if not args.dry_run and found.get('verifyCmd', '') != verify_cmd:
                    found['verifyCmd'] = verify_cmd
                    found['retryCount'] = item['retryCount'] = 0
                    found['lastVerify'] = item['lastVerify'] = None
                    mutated = True
            if max_retries is not None:
                item['maxRetries'] = max_retries
                if not args.dry_run and found.get('maxRetries') != max_retries:
                    found['maxRetries'] = max_retries
                    mutated = True
            if mutated:
                item['updatedAt'] = found['updatedAt'] = _now_iso()
                _bump_and_save(path, doc)
        else:
            title = _clean_text(args.title or '', MAX_TITLE_LEN)
            if not title:
                raise RuntimeError('Todo title is required')
            _ensure_capacity_for_new_item(doc)
            now_iso = _now_iso()
            item = {
                'id': uuid.uuid4().hex[:8],
                'title': title,
                'done': False,
                'status': 'todo',
                'priority': args.priority or 'normal',
                'tier': tier,
                'verifyCmd': verify_cmd or '',
                'maxRetries': max_retries if max_retries is not None else DEFAULT_MAX_RETRIES,
                'retryCount': 0,
                'lastVerify': None,
                'group': _clean_text(args.group or '', MAX_GROUP_LEN),
                'note': _clean_text(args.note or '', MAX_NOTE_LEN),
                'dueDate': due_date,
                'source': 'ai',
                'conversationId': from_conv,
                'assigneeConversationId': None,
                'assigneeTitle': '',
                'dispatchedAt': None,
                'dispatchCount': 0,
                'reports': [],
                'createdAt': now_iso,
                'updatedAt': now_iso,
                'completedAt': None,
            }
            if not args.dry_run:
                doc['items'].insert(0, item)
                _bump_and_save(path, doc)

    brief = _build_dispatch_brief(item, instruction=instruction, coordinator=coordinator)

    if args.dry_run:
        out = {'dryRun': True, 'todoId': item['id'], 'brief': brief}
        print(json.dumps(out, ensure_ascii=False, indent=2) if args.as_json else brief)
        return 0

    if args.to:
        target_title = _clean_text(args.assignee_title or '', MAX_ASSIGNEE_TITLE_LEN) or _try_resolve_conv_title(target_id)
        # Title lookup can block. Check the task again before sending without holding the lock over RPC.
        with _file_lock(path):
            current = _read_doc(path)
            if next((i for i in current['items'] if i['id'] == item['id']), None) != item:
                raise RuntimeError('Todo changed, review it before dispatching again')
            _check_reopen(current, item, 'in_progress')
        _send_agentapi_message(target_id, brief, title=f"[黑板任务] {item['title']}")
    else:
        req_body = {
            'title': new_title,
            'model': model,
            'tags': ['pulse-board'],
            'prompt': [{'text': brief}],
        }
        raw_project = (args.project_id or os.environ.get('ANTIGRAVITY_PROJECT_ID') or '').strip()
        project_id = '' if raw_project == 'outside-of-project' else raw_project
        if not project_id:
            # Inherit coordinator (or sender) projectId even when shell has ANTIGRAVITY_PROJECT_ID=outside-of-project.
            coord_cid = (coordinator or {}).get('conversationId')
            for candidate_cid in (coord_cid, from_conv):
                if candidate_cid:
                    inherited = _try_resolve_conv_meta(candidate_cid).get('projectId', '')
                    if inherited and inherited != 'outside-of-project':
                        project_id = inherited
                        break
        if project_id and project_id != 'outside-of-project':
            req_body['projectId'] = project_id
        created = _call_conversation_service('CreateConversation', req_body)
        conv = created.get('conversation') if isinstance(created, dict) else None
        target_id = _normalize_conv_id((conv or {}).get('id'))
        if not target_id:
            raise RuntimeError('CreateConversation did not return a valid conversation ID')
        target_title = new_title

    with _file_lock(path):
        doc = _read_doc(path)
        live_item = _find_by_id_or_prefix(doc['items'], item['id'])
        now_iso = _now_iso()
        # Preserve a concurrent report or reassignment, but still record delivery.
        if live_item == item and (not live_item['done'] or _can_reopen(doc)):
            if target_title or live_item['assigneeConversationId'] != target_id:
                live_item['assigneeTitle'] = target_title
            live_item['assigneeConversationId'] = target_id
            live_item['status'] = 'in_progress'
            live_item['done'] = False
            live_item['completedAt'] = None
            live_item['retryCount'] = 0
        live_item['dispatchedAt'] = now_iso
        live_item['dispatchCount'] = int(live_item.get('dispatchCount') or 0) + 1
        live_item['updatedAt'] = now_iso
        _push_event(
            doc,
            now_iso,
            type='dispatch',
            todoId=live_item['id'],
            todoTitle=live_item['title'],
            fromConversationId=from_conv or doc['coordinator'].get('conversationId'),
            toConversationId=target_id,
            toTitle=target_title,
            status=live_item['status'],
            message=instruction or f"Dispatched to {target_title or target_id[:8]}",
        )
        _bump_and_save(path, doc)

    result = {
        'dispatched': True,
        'todoId': live_item['id'],
        'conversationId': target_id,
        'conversationTitle': target_title,
        'item': live_item,
    }
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"已派发 [{live_item['id']}] {live_item['title']} -> {target_title or target_id[:8]} ({target_id})")
    return 0


def cmd_verify(path: Path, args):
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    override_cmd = _clean_text(args.cmd or '', MAX_VERIFY_CMD_LEN) if args.cmd is not None else None
    with _file_lock(path):
        doc = _read_doc(path)
        found = _find_by_id_or_prefix(doc['items'], args.id)
        target_id = found['id']
        if override_cmd is not None and found.get('verifyCmd', '') != override_cmd:
            found['verifyCmd'] = override_cmd
            found['retryCount'] = 0
            found['lastVerify'] = None
            found['updatedAt'] = _now_iso()
            _bump_and_save(path, doc)
        cmd_to_run = found.get('verifyCmd') or ''
    if not cmd_to_run:
        raise RuntimeError('No verifyCmd configured on this todo (pass --cmd "<command>" or set --verify-cmd)')

    v_ok, v_code, v_summary = _execute_verify_cmd(cmd_to_run, timeout_sec=args.timeout, cwd=args.cwd or None)
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], target_id)
        now_iso = _now_iso()
        item['lastVerify'] = {
            'ok': v_ok,
            'exitCode': v_code,
            'summary': v_summary,
            'at': now_iso,
        }
        if v_ok:
            item['retryCount'] = 0
        item['updatedAt'] = now_iso
        _push_event(
            doc,
            now_iso,
            type='verify',
            todoId=item['id'],
            todoTitle=item['title'],
            fromConversationId=from_conv,
            toConversationId=item.get('assigneeConversationId'),
            toTitle=item.get('assigneeTitle', ''),
            status=item['status'],
            message=f"{'自动验真通过' if v_ok else f'自动验真失败 (exit {v_code})'}：{v_summary}",
        )
        _bump_and_save(path, doc)

    result = {'ok': v_ok, 'exitCode': v_code, 'lastVerify': item['lastVerify'], 'item': item}
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        tag = '✓ 验真通过' if v_ok else f'✗ 验真失败 (exit {v_code})'
        print(f"{tag} [{item['id']}] {item['title']}：{v_summary}")
    return 0 if v_ok else 2


def cmd_report(path: Path, args):
    message = _clean_text(args.message or '', MAX_REPORT_MSG_LEN)
    if not message:
        raise RuntimeError('Report message is required')
    next_status = args.status if args.status in VALID_STATUSES else None
    from_conv = _normalize_conv_id(args.conversation_id) or _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    author = _clean_text(args.author or '', MAX_AUTHOR_LEN) or (_try_resolve_conv_title(from_conv) if from_conv else '')

    # Pre-read item configuration before running any external verification gate without holding the file lock.
    verify_outcome = None
    if next_status == 'done':
        with _file_lock(path):
            pre_doc = _read_doc(path)
            pre_item = _find_by_id_or_prefix(pre_doc['items'], args.id)
            pre_id = pre_item['id']
            pre_tier = pre_item.get('tier')
            pre_vcmd = pre_item.get('verifyCmd') or ''
        if pre_tier == 'verify' and not pre_vcmd:
            raise RuntimeError('Verification command (--verify-cmd) is required before completing a verify-tier task')
        if pre_vcmd:
            v_ok, v_code, v_summary = _execute_verify_cmd(
                pre_vcmd,
                timeout_sec=getattr(args, 'verify_timeout', 60),
                cwd=getattr(args, 'cwd', None) or None,
            )
            verify_outcome = (pre_id, pre_vcmd, v_ok, v_code, v_summary)

    circuit_broken = False
    verify_failed = False
    capped_for_human = False
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], verify_outcome[0] if verify_outcome else args.id)
        now_iso = _now_iso()
        effective_status = next_status
        report_msg = message

        if verify_outcome is not None:
            _, ran_vcmd, v_ok, v_code, v_summary = verify_outcome
            # Guard against concurrent human accept or verifyCmd edit while subprocess ran outside lock.
            if item.get('done') or (item.get('verifyCmd') or '') != ran_vcmd:
                effective_status = item['status']
            else:
                item['lastVerify'] = {
                    'ok': v_ok,
                    'exitCode': v_code,
                    'summary': v_summary,
                    'at': now_iso,
                }
                if not v_ok:
                    verify_failed = True
                    retry_count = int(item.get('retryCount') or 0) + 1
                    max_retries = int(item.get('maxRetries') or DEFAULT_MAX_RETRIES)
                    item['retryCount'] = retry_count
                    circuit_broken = retry_count >= max_retries
                    effective_status = 'blocked' if circuit_broken else 'in_progress'
                    prefix = f"[验真熔断 {retry_count}/{max_retries} · exit {v_code}]" if circuit_broken else f"[验真未过 {retry_count}/{max_retries} · exit {v_code}]"
                    report_msg = _clean_text(f"{prefix} {v_summary} | 尝试汇报：{message}", MAX_REPORT_MSG_LEN)
                else:
                    item['retryCount'] = 0
                    if item.get('tier') == 'human':
                        effective_status = 'review'
                        capped_for_human = True
                        report_msg = _clean_text(f"[验真通过·待人工拍板] {message}", MAX_REPORT_MSG_LEN)
        elif next_status == 'done' and item.get('tier') == 'human':
            effective_status = 'review'
            capped_for_human = True
            report_msg = _clean_text(f"[待人工拍板] {message}", MAX_REPORT_MSG_LEN)

        if effective_status:
            _check_reopen(doc, item, effective_status)
            item['status'] = effective_status
            item['done'] = effective_status == 'done'
            item['completedAt'] = (item.get('completedAt') or now_iso) if item['done'] else None
        reports = item.setdefault('reports', [])
        reports.insert(0, {
            'id': uuid.uuid4().hex[:8],
            'at': now_iso,
            'status': effective_status or item['status'],
            'conversationId': from_conv,
            'author': author,
            'message': report_msg,
        })
        del reports[MAX_REPORTS_PER_ITEM:]
        item['updatedAt'] = now_iso
        _push_event(
            doc,
            now_iso,
            type='verify' if verify_failed else 'report',
            todoId=item['id'],
            todoTitle=item['title'],
            fromConversationId=from_conv,
            toConversationId=item.get('assigneeConversationId'),
            toTitle=author or item.get('assigneeTitle', ''),
            status=item['status'],
            message=report_msg,
        )
        coordinator = doc['coordinator']
        _bump_and_save(path, doc)

    notified = False
    notify_error = None
    should_notify = args.notify_coordinator and (not verify_failed or circuit_broken)
    if should_notify and coordinator.get('conversationId') and coordinator['conversationId'] != from_conv:
        st_label = STATUS_LABELS.get(item['status'], item['status'])
        who = author or (from_conv[:8] if from_conv else '执行对话')
        header = '[黑板熔断]' if circuit_broken else '[黑板回报]'
        notice = f"{header}[{item['id']}] {item['title']}\n状态：{st_label}\n来源：{who}\n汇报：{report_msg}"
        try:
            _send_agentapi_message(coordinator['conversationId'], notice, title=f"{header} {item['title']}")
            notified = True
        except RuntimeError as err:
            notify_error = str(err)

    result = {'item': item, 'notified': notified}
    if verify_outcome is not None:
        result['verified'] = not verify_failed
        result['circuitBroken'] = circuit_broken
        result['retryCount'] = item.get('retryCount', 0)
        result['maxRetries'] = item.get('maxRetries', DEFAULT_MAX_RETRIES)
    if capped_for_human:
        result['awaitingHumanApproval'] = True
    if notify_error:
        result['notifyError'] = notify_error
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        st_label = STATUS_LABELS.get(item['status'], item['status'])
        extra = '（已通知总控对话）' if notified else (f'（总控通知失败：{notify_error}）' if notify_error else '')
        if verify_failed:
            hint = '已触发连续失败熔断并转阻塞，请停止盲试并汇报诊断问题。' if circuit_broken else '自动验真未通过，请根据报错修复后重新执行 report。'
            print(f"✗ [{item['id']}] {item['title']} -> {st_label}：{report_msg}（{hint}）{extra}", file=sys.stderr)
        else:
            print(f"已回报 [{item['id']}] {item['title']} -> {st_label}：{report_msg}{extra}")
    return 2 if verify_failed else 0


def cmd_accept(path: Path, args):
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    message = _clean_text(args.message or '', MAX_REPORT_MSG_LEN)
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        item['status'] = 'done'
        item['done'] = True
        item['completedAt'] = item.get('completedAt') or now_iso
        item['retryCount'] = 0
        item['updatedAt'] = now_iso
        if message:
            reports = item.setdefault('reports', [])
            reports.insert(0, {
                'id': uuid.uuid4().hex[:8],
                'at': now_iso,
                'status': 'done',
                'conversationId': from_conv,
                'author': '验收通过',
                'message': message,
            })
            del reports[MAX_REPORTS_PER_ITEM:]
        _push_event(
            doc,
            now_iso,
            type='accept',
            todoId=item['id'],
            todoTitle=item['title'],
            fromConversationId=from_conv or doc['coordinator'].get('conversationId'),
            toConversationId=item.get('assigneeConversationId'),
            toTitle=item.get('assigneeTitle', ''),
            status='done',
            message=message or '验收通过并归档',
        )
        coord_id = doc['coordinator'].get('conversationId')
        assignee_id = item.get('assigneeConversationId')
        _bump_and_save(path, doc)

    archived = False
    archive_error = None
    if args.archive and assignee_id and assignee_id != coord_id:
        try:
            _call_conversation_service('UpdateConversation', {
                'conversationId': assignee_id,
                'annotations': {'archived': True},
            })
            archived = True
        except RuntimeError as err:
            archive_error = str(err)

    result = {'item': item, 'archived': archived}
    if archive_error:
        result['archiveError'] = archive_error
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        arch_text = '（已自动归档执行子对话）' if archived else (f'（子对话归档失败：{archive_error}）' if archive_error else '')
        print(f"✓ 已验收完成 [{item['id']}] {item['title']}{arch_text}")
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
    default_conv = _normalize_conv_id(args.conversation_id) or _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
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
            raw_status = raw.get('status') if raw.get('status') in VALID_STATUSES else None
            want_done = (raw_status == 'done') if raw_status is not None else (raw.get('done') is True)
            existing = next((x for x in doc['items'] if _norm_title(x['title']) == key and not x['done']), None)
            if existing is None and want_done:
                existing = next((x for x in doc['items'] if _norm_title(x['title']) == key), None)
            if existing is not None:
                item_changed = False
                if raw.get('priority') in VALID_PRIORITIES and existing['priority'] != raw['priority']:
                    existing['priority'] = raw['priority']
                    item_changed = True
                if 'tier' in raw:
                    nt = _normalize_tier(raw.get('tier'))
                    if existing.get('tier') != nt:
                        existing['tier'] = nt
                        item_changed = True
                if 'verifyCmd' in raw:
                    vc = _clean_text(raw.get('verifyCmd') or '', MAX_VERIFY_CMD_LEN)
                    if existing.get('verifyCmd', '') != vc:
                        existing['verifyCmd'] = vc
                        existing['retryCount'] = 0
                        existing['lastVerify'] = None
                        item_changed = True
                if 'maxRetries' in raw:
                    mr = _normalize_max_retries(raw.get('maxRetries'))
                    if existing.get('maxRetries') != mr:
                        existing['maxRetries'] = mr
                        item_changed = True
                g = _clean_text(raw.get('group', ''), MAX_GROUP_LEN)
                if g and existing['group'] != g:
                    existing['group'] = g
                    item_changed = True
                n = _clean_text(raw.get('note', ''), MAX_NOTE_LEN)
                if n and existing['note'] != n:
                    existing['note'] = n
                    item_changed = True
                if 'dueDate' in raw and raw.get('dueDate') not in (None, ''):
                    parsed_due = _parse_due_date(raw.get('dueDate'))
                    if parsed_due is not _INVALID_DATE and existing.get('dueDate') != parsed_due:
                        existing['dueDate'] = parsed_due
                        item_changed = True
                aid = _normalize_conv_id(raw.get('assigneeConversationId'))
                if aid and existing.get('assigneeConversationId') != aid:
                    existing['assigneeConversationId'] = aid
                    existing['assigneeTitle'] = _clean_text(raw.get('assigneeTitle', ''), MAX_ASSIGNEE_TITLE_LEN)
                    item_changed = True
                if raw_status and existing.get('status') != raw_status:
                    if raw_status == 'done' and existing.get('tier') == 'verify' and not existing.get('verifyCmd'):
                        raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
                    existing['status'] = raw_status
                    existing['done'] = raw_status == 'done'
                    existing['completedAt'] = (existing.get('completedAt') or now_iso) if existing['done'] else None
                    item_changed = True
                    (completed if existing['done'] else updated).append(existing['id'])
                elif want_done and not existing['done']:
                    if existing.get('tier') == 'verify' and not existing.get('verifyCmd'):
                        raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
                    existing['done'] = True
                    existing['status'] = 'done'
                    existing['completedAt'] = now_iso
                    item_changed = True
                    completed.append(existing['id'])
                elif item_changed:
                    updated.append(existing['id'])
                if item_changed:
                    existing['updatedAt'] = now_iso
                    changed = True
            else:
                _ensure_capacity_for_new_item(doc, is_new_active=not want_done)
                status = 'done' if want_done else (raw_status or 'todo')
                aid = _normalize_conv_id(raw.get('assigneeConversationId'))
                at = _clean_text(raw.get('assigneeTitle', ''), MAX_ASSIGNEE_TITLE_LEN) if aid else ''
                parsed_due = _parse_due_date(raw.get('dueDate')) if 'dueDate' in raw else None
                due_val = None if parsed_due is _INVALID_DATE else parsed_due
                new_tier = _normalize_tier(raw.get('tier'))
                new_vcmd = _clean_text(raw.get('verifyCmd') or '', MAX_VERIFY_CMD_LEN)
                if want_done and new_tier == 'verify' and not new_vcmd:
                    raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
                new_item = {
                    'id': uuid.uuid4().hex[:8],
                    'title': title,
                    'done': want_done,
                    'status': status,
                    'priority': raw.get('priority') if raw.get('priority') in VALID_PRIORITIES else 'normal',
                    'tier': new_tier,
                    'verifyCmd': new_vcmd,
                    'maxRetries': _normalize_max_retries(raw.get('maxRetries')),
                    'retryCount': 0,
                    'lastVerify': None,
                    'group': _clean_text(raw.get('group', ''), MAX_GROUP_LEN),
                    'note': _clean_text(raw.get('note', ''), MAX_NOTE_LEN),
                    'dueDate': due_val,
                    'source': raw.get('source') if raw.get('source') in VALID_SOURCES else args.source,
                    'conversationId': _normalize_conv_id(raw.get('conversationId')) or default_conv,
                    'assigneeConversationId': aid,
                    'assigneeTitle': at,
                    'dispatchedAt': None,
                    'dispatchCount': 0,
                    'reports': [],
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
    by_human = bool(getattr(args, 'by_human', False))
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        if item['done'] != done:
            if done and not by_human:
                if item.get('tier') == 'verify' and not item.get('verifyCmd'):
                    raise RuntimeError('Verification command (--verify-cmd) is required for verify-tier task')
                if item.get('verifyCmd'):
                    lv = item.get('lastVerify')
                    if not (isinstance(lv, dict) and lv.get('ok') is True):
                        raise RuntimeError(
                            f'Task [{item["id"]}] has an unverified gate; run "report {item["id"]} --status done --message ..." (or "accept {item["id"]}" for human sign-off)'
                        )
                if item.get('tier') == 'human':
                    raise RuntimeError(
                        f'Task [{item["id"]}] requires human sign-off (👤拍板); run "report {item["id"]} --status review --message ..." or "accept {item["id"]}"'
                    )
            _check_reopen(doc, item, 'done' if done else 'todo')
            item['done'] = done
            item['status'] = 'done' if done else ('in_progress' if item.get('dispatchedAt') else 'todo')
            item['updatedAt'] = now_iso
            item['completedAt'] = now_iso if done else None
            _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'item': item}, ensure_ascii=False))
    else:
        print(f"{'已完成' if done else '已恢复待办'} [{item['id']}] {item['title']}")
    return 0


def cmd_remove(path: Path, args):
    hard = bool(getattr(args, 'hard', False))
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    with _file_lock(path):
        doc = _read_doc(path)
        item = _find_by_id_or_prefix(doc['items'], args.id)
        now_iso = _now_iso()
        doc['items'] = [x for x in doc['items'] if x['id'] != item['id']]
        if not hard:
            trash = [x for x in (doc.get('trash') or []) if x['id'] != item['id']]
            trashed = {**item, 'deletedAt': now_iso}
            trash.insert(0, trashed)
            doc['trash'] = trash[:MAX_TRASH_ITEMS]
        _push_event(
            doc,
            now_iso,
            type='purge' if hard else 'delete',
            todoId=item['id'],
            todoTitle=item['title'],
            fromConversationId=from_conv,
            toConversationId=item.get('assigneeConversationId'),
            toTitle=item.get('assigneeTitle', ''),
            status=item.get('status'),
            message='彻底删除' if hard else '移入回收站',
        )
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'removed': item['id'], 'softDeleted': not hard}, ensure_ascii=False))
    else:
        if hard:
            print(f"已彻底删除 [{item['id']}] {item['title']}")
        else:
            print(f"已移入回收站 [{item['id']}] {item['title']}（可用 restore {item['id']} 恢复）")
    return 0


def cmd_restore(path: Path, args):
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    with _file_lock(path):
        doc = _read_doc(path)
        trash = doc.get('trash') or []
        trashed = _find_by_id_or_prefix(trash, args.id)
        _ensure_capacity_for_new_item(doc, is_new_active=not trashed.get('done'))
        now_iso = _now_iso()
        doc['trash'] = [x for x in trash if x['id'] != trashed['id']]
        restored = {k: v for k, v in trashed.items() if k != 'deletedAt'}
        if any(x['id'] == restored['id'] for x in doc['items']):
            restored['id'] = uuid.uuid4().hex[:8]
        restored['updatedAt'] = now_iso
        doc['items'].insert(0, restored)
        _push_event(
            doc,
            now_iso,
            type='restore',
            todoId=restored['id'],
            todoTitle=restored['title'],
            fromConversationId=from_conv,
            toConversationId=restored.get('assigneeConversationId'),
            toTitle=restored.get('assigneeTitle', ''),
            status=restored.get('status'),
            message='从回收站恢复任务',
        )
        _bump_and_save(path, doc)
    if args.as_json:
        print(json.dumps({'restored': restored['id'], 'item': restored}, ensure_ascii=False))
    else:
        print(f"↩ 已从回收站恢复 [{restored['id']}] {restored['title']}")
    return 0


def cmd_trash(path: Path, args):
    from_conv = _normalize_conv_id(os.environ.get('ANTIGRAVITY_CONVERSATION_ID', ''))
    if args.empty and args.purge:
        raise RuntimeError('Pass either --purge <id> or --empty, not both')
    if args.empty:
        with _file_lock(path):
            doc = _read_doc(path)
            count = len(doc.get('trash') or [])
            if count:
                now_iso = _now_iso()
                doc['trash'] = []
                _push_event(doc, now_iso, type='purge', fromConversationId=from_conv, message=f'清空回收站 ({count} 项)')
                _bump_and_save(path, doc)
        if args.as_json:
            print(json.dumps({'emptied': count}, ensure_ascii=False))
        else:
            print(f'已清空回收站（共 {count} 项）。')
        return 0
    if args.purge:
        with _file_lock(path):
            doc = _read_doc(path)
            trash = doc.get('trash') or []
            target = _find_by_id_or_prefix(trash, args.purge)
            now_iso = _now_iso()
            doc['trash'] = [x for x in trash if x['id'] != target['id']]
            _push_event(doc, now_iso, type='purge', todoId=target['id'], todoTitle=target['title'], fromConversationId=from_conv, status=target.get('status'), message='从回收站彻底删除')
            _bump_and_save(path, doc)
        if args.as_json:
            print(json.dumps({'purged': target['id']}, ensure_ascii=False))
        else:
            print(f"已从回收站彻底删除 [{target['id']}] {target['title']}")
        return 0

    doc = _read_doc(path)
    trash = doc.get('trash') or []
    if args.as_json:
        print(json.dumps({'trashCount': len(trash), 'trash': trash}, ensure_ascii=False, indent=2))
        return 0
    if not trash:
        print('回收站为空。')
        return 0
    for item in trash:
        del_at = (item.get('deletedAt') or '')[:19].replace('T', ' ')
        grp = f" #{item['group']}" if item.get('group') else ''
        print(f"🗑 {item['id']}  {item['title']}{grp}  (删除于 {del_at})")
    return 0


def cmd_clear_done(path: Path, args):
    today_d = _local_today()
    cutoff_date = None
    if args.before:
        cutoff_date = _normalize_due_date(args.before, today=today_d, strict=True)
        if not cutoff_date:
            raise RuntimeError('--before must be a valid date')
    elif args.keep_days is not None:
        if args.keep_days < 0 or args.keep_days > 3650:
            raise RuntimeError('--keep-days must be between 0 and 3650')
        if args.keep_days > 0:
            cutoff_date = (today_d - timedelta(days=args.keep_days)).isoformat()

    def _keep(entry):
        if not entry.get('done'):
            return True
        if not cutoff_date:
            return False
        stamp = entry.get('completedAt') or entry.get('updatedAt') or entry.get('createdAt') or ''
        try:
            dt = datetime.fromisoformat(str(stamp).replace('Z', '+00:00')).astimezone().date().isoformat()
        except ValueError:
            return False
        return dt >= cutoff_date

    with _file_lock(path):
        doc = _read_doc(path)
        before = len(doc['items'])
        doc['items'] = [x for x in doc['items'] if _keep(x)]
        removed = before - len(doc['items'])
        if removed:
            _bump_and_save(path, doc)
    if args.as_json:
        out = {'cleared': removed}
        if cutoff_date:
            out['cutoffDate'] = cutoff_date
        print(json.dumps(out, ensure_ascii=False))
    else:
        suffix = f'（保留 {cutoff_date} 及之后完成项）' if cutoff_date else ''
        print(f"已清理 {removed} 条已完成待办{suffix}。")
    return 0


def build_parser(prog='todo-cli.py'):
    parser = argparse.ArgumentParser(prog=prog, description='Antigravity Pulse shared blackboard & todo CLI')
    parser.add_argument('--file', type=Path, help='Override path to todos.json')
    sub = parser.add_subparsers(dest='todo_action', required=True)

    p_list = sub.add_parser('list', help='List todos (active by default)')
    p_list.add_argument('--all', action='store_true', help='Include completed todos')
    p_list.add_argument('--done', action='store_true', help='Show only completed todos')
    p_list.add_argument('--group', help='Filter by group name')
    p_list.add_argument('--status', choices=VALID_STATUSES, help='Filter by blackboard status')
    p_list.add_argument('--assignee', help='Filter by assigned conversation GUID')
    p_list.add_argument('--date', default='', help='Filter by due date (YYYY-MM-DD, today, tomorrow, +Nd, or none)')
    p_list.add_argument('--overdue', action='store_true', help='Show only overdue active todos')
    p_list.add_argument('--unscheduled', action='store_true', help='Show only todos without a due date')
    p_list.add_argument('--week', action='store_true', help='Show only todos scheduled in the current Mon-Sun week')
    p_list.add_argument('--json', dest='as_json', action='store_true')

    p_board = sub.add_parser('board', help='Show shared blackboard overview (coordinator, statuses, items, events)')
    p_board.add_argument('--all', action='store_true', help='Include completed items')
    p_board.add_argument('--json', dest='as_json', action='store_true')

    p_convs = sub.add_parser('conversations', help='List live Antigravity conversations available for dispatch')
    p_convs.add_argument('--limit', type=int, default=40)
    p_convs.add_argument('--search', default='')
    p_convs.add_argument('--include-archived', action='store_true')
    p_convs.add_argument('--json', dest='as_json', action='store_true')

    p_coord = sub.add_parser('coordinator', help='Show, set, or clear the coordinator conversation')
    p_coord.add_argument('coord_action', nargs='?', choices=('show', 'set', 'clear'), default='show')
    p_coord.add_argument('conversation_id', nargs='?', default='')
    p_coord.add_argument('--current', action='store_true', help='Use ANTIGRAVITY_CONVERSATION_ID as coordinator')
    p_coord.add_argument('--title', default='')
    p_coord.add_argument('--json', dest='as_json', action='store_true')

    p_add = sub.add_parser('add', help='Add a todo item')
    p_add.add_argument('title', help='Todo title')
    p_add.add_argument('--group', default='', help='Optional category/project group')
    p_add.add_argument('--priority', choices=VALID_PRIORITIES, default=None)
    p_add.add_argument('--tier', default=None, help='Autonomy tier: auto, verify, human, or none')
    p_add.add_argument('--verify-cmd', default=None, help='Deterministic shell command required to verify completion')
    p_add.add_argument('--max-retries', type=int, default=None, help='Circuit-breaker max verification retries (1..10, default 3)')
    p_add.add_argument('--status', choices=VALID_STATUSES, default=None)
    p_add.add_argument('--note', default='', help='Optional short note')
    p_add.add_argument('--due', default=None, help='Optional due date (YYYY-MM-DD, today, tomorrow, +Nd, or none)')
    p_add.add_argument('--source', choices=VALID_SOURCES, default='manual')
    p_add.add_argument('--conversation-id', default='', help='Optional source conversation GUID')
    p_add.add_argument('--assignee', default='', help='Optional assigned conversation GUID')
    p_add.add_argument('--assignee-title', default='', help='Optional assigned conversation title')
    p_add.add_argument('--no-dedupe', dest='dedupe', action='store_false', default=True)
    p_add.add_argument('--json', dest='as_json', action='store_true')

    p_assign = sub.add_parser('assign', help='Assign a todo to a specific conversation on the blackboard')
    p_assign.add_argument('id', help='Todo ID or unique prefix')
    p_assign.add_argument('--to', default='', help='Target conversation GUID')
    p_assign.add_argument('--title', default='', help='Optional target conversation title')
    p_assign.add_argument('--clear', action='store_true', help='Clear assignment')
    p_assign.add_argument('--status', choices=VALID_STATUSES, default=None)
    p_assign.add_argument('--json', dest='as_json', action='store_true')

    p_dispatch = sub.add_parser('dispatch', help='Dispatch a todo to an existing or newly created conversation')
    p_dispatch.add_argument('id', nargs='?', default='', help='Existing todo ID (omit when using --title)')
    p_dispatch.add_argument('--title', default='', help='Create a new todo and dispatch immediately')
    p_dispatch.add_argument('--group', default='')
    p_dispatch.add_argument('--priority', choices=VALID_PRIORITIES, default='normal')
    p_dispatch.add_argument('--tier', default=None, help='Autonomy tier: auto, verify, human, or none')
    p_dispatch.add_argument('--verify-cmd', default=None, help='Deterministic shell command required to verify completion')
    p_dispatch.add_argument('--max-retries', type=int, default=None, help='Circuit-breaker max verification retries (1..10)')
    p_dispatch.add_argument('--note', default='')
    p_dispatch.add_argument('--due', default=None, help='Optional due date (YYYY-MM-DD, today, tomorrow, +Nd, or none)')
    p_dispatch.add_argument('--to', default='', help='Existing target conversation GUID')
    p_dispatch.add_argument('--assignee-title', default='')
    p_dispatch.add_argument('--new-title', default='', help='Create a new dedicated conversation with this title')
    p_dispatch.add_argument('--model', default='flash', help='Model tier/ID when creating a new conversation')
    p_dispatch.add_argument('--project-id', default='', help='Optional projectId for new conversation')
    p_dispatch.add_argument('--instruction', default='', help='Extra instruction appended to the dispatch brief')
    p_dispatch.add_argument('--dry-run', action='store_true', help='Print the dispatch brief without sending')
    p_dispatch.add_argument('--json', dest='as_json', action='store_true')

    p_verify = sub.add_parser('verify', help='Run the deterministic verifyCmd gate for a todo')
    p_verify.add_argument('id', help='Todo ID or unique prefix')
    p_verify.add_argument('--cmd', default=None, help='Optional verification command to save and execute')
    p_verify.add_argument('--timeout', type=int, default=60, help='Verification timeout in seconds (default 60)')
    p_verify.add_argument('--cwd', default='', help='Optional working directory for verification command')
    p_verify.add_argument('--json', dest='as_json', action='store_true')

    p_report = sub.add_parser('report', help='Post a progress/completion report to the shared blackboard')
    p_report.add_argument('id', help='Todo ID or unique prefix')
    p_report.add_argument('--status', choices=VALID_STATUSES, default=None)
    p_report.add_argument('--message', required=True, help='Short progress or completion summary')
    p_report.add_argument('--author', default='', help='Optional sender/conversation label')
    p_report.add_argument('--conversation-id', default='', help='Optional reporter conversation GUID')
    p_report.add_argument('--verify-timeout', type=int, default=60, help='Timeout in seconds when running verifyCmd on --status done')
    p_report.add_argument('--cwd', default='', help='Optional working directory when running verifyCmd')
    p_report.add_argument('--notify-coordinator', action='store_true', help='Send a completion/progress ping back to the coordinator conversation')
    p_report.add_argument('--json', dest='as_json', action='store_true')

    p_accept = sub.add_parser('accept', help='Accept a review/completed task and optionally archive its worker conversation')
    p_accept.add_argument('id', help='Todo ID or unique prefix')
    p_accept.add_argument('--message', default='', help='Optional acceptance note')
    p_accept.add_argument('--archive', action='store_true', help='Archive the assigned worker conversation via ConversationService')
    p_accept.add_argument('--json', dest='as_json', action='store_true')

    p_sync = sub.add_parser('sync', help='Batch upsert todos from JSON (dedupes active items by title)')
    p_sync.add_argument('--json', dest='json_str', help='JSON array string')
    p_sync.add_argument('--json-file', help='Path to JSON file')
    p_sync.add_argument('--source', choices=VALID_SOURCES, default='ai')
    p_sync.add_argument('--conversation-id', default='', help='Optional source conversation GUID')
    p_sync.add_argument('--output-json', dest='as_json', action='store_true')

    for name in ('done', 'undone', 'remove', 'restore'):
        p = sub.add_parser(name, help=f'Mark todo as {name}')
        p.add_argument('id', help='Todo ID or unique prefix')
        if name == 'done':
            p.add_argument('--by-human', action='store_true', help='Explicit human check-off (e.g. Apple Reminders sync)')
        if name == 'remove':
            p.add_argument('--hard', action='store_true', help='Bypass trash and permanently delete immediately')
        p.add_argument('--json', dest='as_json', action='store_true')

    p_trash = sub.add_parser('trash', help='List, permanently purge, or empty soft-deleted todos in trash')
    p_trash.add_argument('--purge', default='', help='Permanently delete a trashed item by ID or unique prefix')
    p_trash.add_argument('--empty', action='store_true', help='Permanently empty all items in trash')
    p_trash.add_argument('--json', dest='as_json', action='store_true')

    p_resched = sub.add_parser('reschedule', help='Set, clear, or roll over due dates')
    p_resched.add_argument('id', nargs='?', default='', help='Todo ID or unique prefix (omit with --all-overdue)')
    p_resched.add_argument('--due', default=None, help='Target date: YYYY-MM-DD, today, tomorrow, +Nd, or none')
    p_resched.add_argument('--all-overdue', action='store_true', help='Reschedule all overdue active todos (defaults to today)')
    p_resched.add_argument('--json', dest='as_json', action='store_true')

    p_clear = sub.add_parser('clear-done', help='Remove completed todos (optionally older than a cutoff)')
    p_clear.add_argument('--keep-days', type=int, default=None, help='Keep completed todos from the last N days')
    p_clear.add_argument('--before', default='', help='Only clear todos completed strictly before date (YYYY-MM-DD)')
    p_clear.add_argument('--json', dest='as_json', action='store_true')
    return parser


def main(argv=None, prog='todo-cli.py'):
    args = build_parser(prog=prog).parse_args(argv)
    path = args.file.expanduser() if args.file else default_todos_file()
    try:
        if args.todo_action == 'list':
            return cmd_list(path, args)
        if args.todo_action == 'board':
            return cmd_board(path, args)
        if args.todo_action == 'conversations':
            return cmd_conversations(args)
        if args.todo_action == 'coordinator':
            return cmd_coordinator(path, args)
        if args.todo_action == 'add':
            return cmd_add(path, args)
        if args.todo_action == 'reschedule':
            return cmd_reschedule(path, args)
        if args.todo_action == 'assign':
            return cmd_assign(path, args)
        if args.todo_action == 'dispatch':
            return cmd_dispatch(path, args)
        if args.todo_action == 'verify':
            return cmd_verify(path, args)
        if args.todo_action == 'report':
            return cmd_report(path, args)
        if args.todo_action == 'accept':
            return cmd_accept(path, args)
        if args.todo_action == 'sync':
            return cmd_sync(path, args)
        if args.todo_action == 'done':
            return cmd_set_done(path, args, True)
        if args.todo_action == 'undone':
            return cmd_set_done(path, args, False)
        if args.todo_action == 'remove':
            return cmd_remove(path, args)
        if args.todo_action == 'restore':
            return cmd_restore(path, args)
        if args.todo_action == 'trash':
            return cmd_trash(path, args)
        if args.todo_action == 'clear-done':
            return cmd_clear_done(path, args)
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as err:
        print(f'Antigravity Pulse Todo: {err}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

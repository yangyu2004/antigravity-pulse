#!/usr/bin/env python3
"""3-way bidirectional sync engine: Apple Reminders (Pulse待办) <-> Antigravity Pulse."""
from __future__ import annotations

import argparse
from datetime import date, datetime, timezone
try:
    import fcntl
except ImportError:  # pragma: no cover - Windows import compatibility
    fcntl = None  # type: ignore[assignment]
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import uuid
from typing import Any, Optional

SCHEMA_VERSION = 1
DEFAULT_LIST_NAME = "Pulse待办"
BASE_DIR = Path(__file__).resolve().parent
_RUNTIME_ROOT = Path.home() / "Library" / "Application Support" / "PulseRemindersSync"
DEFAULT_TODOS_FILE = Path.home() / "Library" / "Application Support" / "AntigravityPulse" / "todos.json"
_LOCAL_TODO_CLI = BASE_DIR.parent / "todo-cli.py"
_INSTALLED_TODO_CLI = Path.home() / ".gemini" / "config" / "plugins" / "antigravity-pulse" / "compat" / "todo-cli.py"
DEFAULT_TODO_CLI = _LOCAL_TODO_CLI if _LOCAL_TODO_CLI.is_file() else _INSTALLED_TODO_CLI
_RUNTIME_HELPER = _RUNTIME_ROOT / "PulseRemindersSync.app" / "Contents" / "MacOS" / "PulseRemindersSync"
_LOCAL_HELPER = BASE_DIR / "bin" / "PulseRemindersSync.app" / "Contents" / "MacOS" / "PulseRemindersSync"
DEFAULT_HELPER = _RUNTIME_HELPER if _RUNTIME_HELPER.is_file() else _LOCAL_HELPER
DEFAULT_STATE_FILE = _RUNTIME_ROOT / "state" / "sync_state.json"
DEFAULT_LOG_FILE = _RUNTIME_ROOT / "logs" / "sync.log"
DEFAULT_MAX_LOG_BYTES = 1024 * 1024
DEFAULT_IMPORT_GROUP = "提醒事项"
# todo-cli.py and todos.mjs strictly validate source in ('manual', 'ai').
DEFAULT_IMPORT_SOURCE = "manual"
MAX_PULSE_NOTE_LEN = 240
MAX_PULSE_TITLE_LEN = 140
MAX_REM_NOTE_BODY_LEN = 1200
MASS_DELETE_THRESHOLD = 10

ID_RE = re.compile(r"^[a-zA-Z0-9_-]{4,64}$")
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$", re.ASCII)
ANCHOR_RE = re.compile(r"\[pulse:([a-zA-Z0-9_-]{4,64})\]")
STATUS_PREFIX_RE = re.compile(r"^(?:\[(?:阻塞|待验收)\]\s*)+")
FALLBACK_ADD_ID_RE = re.compile(r"^(?:已添加|已更新)\s+\[([a-zA-Z0-9_-]{4,64})\]")

PULSE_TO_REM_PRIORITY = {"high": 1, "normal": 5, "low": 9}
VALID_REM_PRIORITIES = (0, 1, 5, 9)


class SyncError(RuntimeError):
    pass


class HelperError(SyncError):
    def __init__(self, code: str, message: str, exit_code: int = 1):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message
        self.exit_code = exit_code


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_ts(val: Any) -> float:
    if not isinstance(val, str) or not val.strip():
        return 0.0
    try:
        return datetime.fromisoformat(val.strip().replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


def is_valid_id(val: Any) -> bool:
    return isinstance(val, str) and ID_RE.match(val.strip()) is not None


def short_hash(val: str) -> str:
    return hashlib.sha256(val.encode("utf-8", errors="replace")).hexdigest()[:8]


def ensure_private_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


def truncate_log_if_needed(log_file: Path, max_bytes: int) -> None:
    if max_bytes <= 0 or not log_file.exists():
        return
    try:
        size = log_file.stat().st_size
    except OSError:
        return
    if size < max_bytes:
        return
    keep = max(128, max_bytes // 2)
    try:
        with log_file.open("rb") as fh:
            fh.seek(max(0, size - keep))
            tail = fh.read()
        nl = tail.find(b"\n")
        if nl != -1 and nl + 1 < len(tail):
            tail = tail[nl + 1 :]
        header = b"[log truncated due to size limit]\n"
        tmp = log_file.with_name(f"{log_file.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
        fd = os.open(str(tmp), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        try:
            with os.fdopen(fd, "wb") as out:
                out.write(header + tail)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, log_file)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass
    except OSError:
        pass


def log_line(log_file: Optional[Path], max_bytes: int, level: str, message: str, *, dry_run: bool = False) -> None:
    if log_file is None or dry_run:
        return
    try:
        ensure_private_dir(log_file.parent)
        truncate_log_if_needed(log_file, max_bytes)
        clean_msg = re.sub(r"[\r\n]+", " ", message).strip()
        line = f"{now_iso()} [{level}] {clean_msg}\n".encode("utf-8", errors="replace")
        fd = os.open(str(log_file), os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "ab") as fh:
            fh.write(line)
        try:
            os.chmod(log_file, 0o600)
        except OSError:
            pass
    except OSError:
        pass


def normalize_due(raw: Any) -> Optional[str]:
    if raw is None or raw == "" or not isinstance(raw, str):
        return None
    m = DATE_RE.match(raw.strip())
    if not m:
        return None
    y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not (2000 <= y <= 2100):
        return None
    try:
        return date(y, mo, d).isoformat()
    except ValueError:
        return None


def map_pulse_priority(raw: Any) -> int:
    return PULSE_TO_REM_PRIORITY.get(str(raw or "normal"), 5)


def map_rem_priority(raw: Any) -> str:
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return "normal"
    if 1 <= val <= 4:
        return "high"
    if 6 <= val <= 9:
        return "low"
    return "normal"


def normalize_multiline(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    lines = [ln.rstrip() for ln in raw.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def clean_single_line(raw: Any, max_len: int) -> str:
    if not isinstance(raw, str):
        return ""
    return re.sub(r"\s+", " ", raw.replace("\r", " ").replace("\n", " ").replace("\t", " ")).strip()[:max_len]


def raw_anchors(text: Any) -> list[str]:
    """Return every [pulse:<id>] match WITHOUT deduplication."""
    if not isinstance(text, str) or not text:
        return []
    return [m.group(1) for m in ANCHOR_RE.finditer(text)]


def extract_anchors(text: Any) -> list[str]:
    """Return unique [pulse:<id>] matches in order."""
    seen: set[str] = set()
    out: list[str] = []
    for aid in raw_anchors(text):
        if aid not in seen:
            seen.add(aid)
            out.append(aid)
    return out


def strip_anchors(text: Any) -> str:
    return normalize_multiline(ANCHOR_RE.sub("", text)) if isinstance(text, str) and text else ""


def append_anchor(body: str, pulse_id: str) -> str:
    anchor = f"[pulse:{pulse_id}]"
    norm = strip_anchors(body)
    return f"{norm}\n{anchor}" if norm else anchor


def render_title(pulse_item: dict[str, Any]) -> str:
    raw_title = clean_single_line(pulse_item.get("title", ""), MAX_PULSE_TITLE_LEN)
    status = pulse_item.get("status")
    if status == "blocked":
        base = STATUS_PREFIX_RE.sub("", raw_title).strip() or raw_title
        return f"[阻塞] {base}"
    if status == "review":
        base = STATUS_PREFIX_RE.sub("", raw_title).strip() or raw_title
        return f"[待验收] {base}"
    return raw_title


def render_notes_body(pulse_item: dict[str, Any]) -> str:
    parts: list[str] = []
    note = normalize_multiline(pulse_item.get("note", ""))
    if note:
        parts.append(note)
    reports = pulse_item.get("reports")
    if isinstance(reports, list) and reports and isinstance(reports[0], dict):
        msg = clean_single_line(reports[0].get("message", ""), 300)
        if msg:
            author = clean_single_line(reports[0].get("author", ""), 48)
            parts.append(f"最新汇报（{author}）：{msg}" if author else f"最新汇报：{msg}")
    body = "\n".join(parts)
    return body[:MAX_REM_NOTE_BODY_LEN].rstrip() if len(body) > MAX_REM_NOTE_BODY_LEN else body


def render_notes(pulse_item: dict[str, Any]) -> str:
    return append_anchor(render_notes_body(pulse_item), str(pulse_item["id"]))


def merge_user_notes_with_pulse(
    rem_notes: str,
    last_pulse_notes: Optional[str],
    want_pulse_notes: str,
    pulse_id: str,
) -> str:
    """Keep custom lines added in Reminders while refreshing Pulse-managed body."""
    rem_body = strip_anchors(rem_notes)
    last_body = strip_anchors(last_pulse_notes or "")
    want_body = strip_anchors(want_pulse_notes)
    if not last_body or rem_body == last_body:
        return append_anchor(want_body, pulse_id)
    last_lines = {ln.strip() for ln in last_body.split("\n") if ln.strip()}
    want_lines = {ln.strip() for ln in want_body.split("\n") if ln.strip()}
    extra = [ln for ln in rem_body.split("\n") if ln.strip() and ln.strip() not in last_lines and ln.strip() not in want_lines]
    if not extra:
        return append_anchor(want_body, pulse_id)
    merged = want_body + ("\n" if want_body else "") + "\n".join(extra)
    if len(merged) > MAX_REM_NOTE_BODY_LEN + 400:
        merged = merged[: MAX_REM_NOTE_BODY_LEN + 400].rstrip()
    return append_anchor(merged, pulse_id)


def empty_state(list_name: str = DEFAULT_LIST_NAME) -> dict[str, Any]:
    return {
        "schema": SCHEMA_VERSION,
        "listId": None,
        "listName": list_name,
        "lastSyncAt": None,
        "lastAuthStatus": None,
        "mappings": {},
        "unlinkedItemIds": [],
        "warnedOrphanIds": [],
    }


def load_state(path: Path, list_name: str) -> dict[str, Any]:
    if not path.exists():
        return empty_state(list_name)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as err:
        raise SyncError(f"Corrupt state file {path}: {err}") from err
    if not isinstance(raw, dict) or raw.get("schema") != SCHEMA_VERSION or not isinstance(raw.get("mappings"), dict):
        raise SyncError(f"Invalid state schema in {path}")
    raw.setdefault("listId", None)
    raw.setdefault("listName", list_name)
    raw.setdefault("lastSyncAt", None)
    raw.setdefault("lastAuthStatus", None)
    if not isinstance(raw.get("unlinkedItemIds"), list):
        raw["unlinkedItemIds"] = []
    if not isinstance(raw.get("warnedOrphanIds"), list):
        raw["warnedOrphanIds"] = []
    return raw


def save_state_atomic(path: Path, state: dict[str, Any]) -> None:
    ensure_private_dir(path.parent)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    payload = (json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode("utf-8")
    try:
        fd = os.open(str(tmp), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        try:
            dir_fd = os.open(str(path.parent), os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def load_todos_doc(path: Path) -> dict[str, Any]:
    if not path.exists():
        raise SyncError(f"Todos file not found: {path}")
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as err:
        raise SyncError(f"Failed to read todos file {path}: {err}") from err
    if not isinstance(raw, dict) or raw.get("schema") != 1 or not isinstance(raw.get("items"), list):
        raise SyncError(f"Invalid todos.json schema in {path}")
    return raw


def _run_helper(
    helper: Path,
    args: list[str],
    payload: Optional[dict[str, Any]] = None,
    timeout: int = 30,
) -> dict[str, Any]:
    if not helper.exists():
        raise HelperError("helper_missing", f"Helper binary not found: {helper}")
    stdin_text = json.dumps(payload, ensure_ascii=False) if payload is not None else None
    try:
        proc = subprocess.run(
            [str(helper), *args],
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
        )
    except subprocess.TimeoutExpired as err:
        raise HelperError("helper_timeout", f"Helper timed out on {args[0]}") from err
    except OSError as err:
        raise HelperError("helper_exec_failed", str(err)) from err

    raw_out = (proc.stdout or "").strip()
    data: Optional[dict[str, Any]] = None
    if raw_out:
        try:
            parsed = json.loads(raw_out)
            if isinstance(parsed, dict):
                data = parsed
        except json.JSONDecodeError:
            data = None
    if proc.returncode != 0 or data is None or not data.get("ok"):
        code = str((data or {}).get("error") or f"exit_{proc.returncode}")
        msg = str((data or {}).get("message") or (proc.stderr or raw_out)[:240] or f"exit {proc.returncode}")
        raise HelperError(code, msg, exit_code=proc.returncode)
    return data


def _safe_cli_env() -> dict[str, str]:
    keep = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


def _run_todo_cli(todo_cli: Path, todos_file: Path, sub_args: list[str], timeout: int = 15) -> tuple[str, Optional[dict[str, Any]]]:
    cmd = [sys.executable, str(todo_cli), "--file", str(todos_file), *sub_args]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, shell=False, env=_safe_cli_env())
    except subprocess.TimeoutExpired as err:
        raise SyncError(f"todo-cli timed out on {sub_args[0]}") from err
    except OSError as err:
        raise SyncError(f"todo-cli exec failed: {err}") from err
    out = (proc.stdout or "").strip()
    if proc.returncode != 0:
        raise SyncError(f"todo-cli {sub_args[0]} failed (exit {proc.returncode}): {(proc.stderr or out)[:240]}")
    parsed: Optional[dict[str, Any]] = None
    if out:
        try:
            obj = json.loads(out)
            if isinstance(obj, dict):
                parsed = obj
        except json.JSONDecodeError:
            parsed = None
    return out, parsed


def pulse_cli_done(todo_cli: Path, todos_file: Path, pulse_id: str) -> dict[str, Any]:
    _, parsed = _run_todo_cli(todo_cli, todos_file, ["done", "--by-human", "--json", "--", pulse_id])
    item = (parsed or {}).get("item") if isinstance(parsed, dict) else None
    return item if isinstance(item, dict) else {}


def pulse_cli_undone(todo_cli: Path, todos_file: Path, pulse_id: str) -> dict[str, Any]:
    _, parsed = _run_todo_cli(todo_cli, todos_file, ["undone", "--json", "--", pulse_id])
    item = (parsed or {}).get("item") if isinstance(parsed, dict) else None
    return item if isinstance(item, dict) else {}


def pulse_cli_add(
    todo_cli: Path,
    todos_file: Path,
    title: str,
    note: str,
    priority: str,
    due_date: Optional[str],
    group: str = DEFAULT_IMPORT_GROUP,
    source: str = DEFAULT_IMPORT_SOURCE,
) -> tuple[str, dict[str, Any]]:
    clean_title = clean_single_line(title, MAX_PULSE_TITLE_LEN)
    if not clean_title:
        raise SyncError("Cannot import reminder with empty title")
    clean_note = clean_single_line(note, MAX_PULSE_NOTE_LEN)
    args = [
        "add",
        f"--group={group}",
        f"--source={source}",
        f"--priority={priority}",
        f"--note={clean_note}",
        "--no-dedupe",
        "--json",
    ]
    if due_date:
        args.append(f"--due={due_date}")
    args.extend(["--", clean_title])
    out, parsed = _run_todo_cli(todo_cli, todos_file, args)
    item = (parsed or {}).get("item") if isinstance(parsed, dict) else None
    new_id = item.get("id") if isinstance(item, dict) else None
    if not is_valid_id(new_id):
        m = FALLBACK_ADD_ID_RE.match(out)
        new_id = m.group(1) if m else None
    if not is_valid_id(new_id):
        raise SyncError(f"Failed to extract new Pulse ID from todo-cli output: {out[:160]}")
    fallback = {"id": str(new_id), "title": clean_title, "note": clean_note, "dueDate": due_date, "priority": priority, "status": "todo", "done": False, "reports": []}
    if isinstance(item, dict):
        return str(new_id), ({**item, "id": str(new_id)} if item.get("id") != str(new_id) else item)
    return str(new_id), fallback


def _record_mapping(
    pulse_item: dict[str, Any],
    rem_item: dict[str, Any],
    done_state: bool,
    actual_notes: Optional[str] = None,
) -> dict[str, Any]:
    pid = str(pulse_item["id"])
    p_title = render_title(pulse_item)
    p_notes = render_notes(pulse_item)
    p_due = normalize_due(pulse_item.get("dueDate"))
    p_prio = map_pulse_priority(pulse_item.get("priority"))
    written_notes = normalize_multiline(actual_notes if actual_notes is not None else rem_item.get("notes", p_notes))
    return {
        "pulseId": pid,
        "reminderId": str(rem_item.get("itemId") or ""),
        "externalId": str(rem_item.get("externalId") or ""),
        "lastSyncedDone": bool(done_state),
        "lastPulseTitle": p_title,
        "lastPulseNotes": p_notes,
        "lastPulseDueDate": p_due,
        "lastPulsePriority": p_prio,
        "lastSyncedTitle": str(rem_item.get("title") or p_title),
        "lastSyncedNotes": written_notes,
        "lastSyncedDueDate": normalize_due(rem_item.get("dueDate")),
        "lastSyncedPriority": int(rem_item.get("priority", p_prio) or 0),
        "lastPulseUpdatedAt": pulse_item.get("updatedAt"),
        "lastPulseCompletedAt": pulse_item.get("completedAt"),
        "lastReminderModifiedAt": rem_item.get("lastModifiedDate"),
        "lastReminderCompletedAt": rem_item.get("completionDate"),
        "syncedAt": now_iso(),
    }


def _match_remote(
    pid: str,
    mapping: Optional[dict[str, Any]],
    rem_by_id: dict[str, dict[str, Any]],
    rem_by_ext: dict[str, list[dict[str, Any]]],
    rem_by_anchor: dict[str, list[dict[str, Any]]],
    consumed_rem_ids: set[str],
    reserved_by_other: set[str],
    log_file: Optional[Path],
    max_log_bytes: int,
    dry_run: bool,
) -> Optional[dict[str, Any]]:
    def _eligible(rem: dict[str, Any]) -> bool:
        rid = str(rem.get("itemId") or "")
        if not rid or rid in consumed_rem_ids or rid in reserved_by_other:
            return False
        anchors = raw_anchors(rem.get("notes", ""))
        return not anchors or anchors == [pid]

    if mapping:
        rid = mapping.get("reminderId")
        if isinstance(rid, str) and rid in rem_by_id and rid not in consumed_rem_ids:
            # Return even if anchor mismatched so caller can detect and unlink anchor_conflict.
            return rem_by_id[rid]
        ext = mapping.get("externalId")
        if isinstance(ext, str) and ext:
            cands = [r for r in rem_by_ext.get(ext, []) if _eligible(r)]
            if len(cands) == 1:
                return cands[0]

    anchor_matches = [
        r for r in rem_by_anchor.get(pid, [])
        if str(r.get("itemId") or "") not in consumed_rem_ids and str(r.get("itemId") or "") not in reserved_by_other
    ]
    if len(anchor_matches) == 1:
        return anchor_matches[0]
    if len(anchor_matches) > 1:
        log_line(log_file, max_log_bytes, "WARN", f"duplicate_anchors pulse={pid} count={len(anchor_matches)}", dry_run=dry_run)
        if mapping and mapping.get("reminderId"):
            for r in anchor_matches:
                if r.get("itemId") == mapping["reminderId"]:
                    return r
        return max(anchor_matches, key=lambda r: parse_ts(r.get("lastModifiedDate")))
    return None


def _resolve_done_direction(base_done_raw: Any, pulse_item: dict[str, Any], rem_item: dict[str, Any]) -> tuple[str, bool]:
    pulse_done = bool(pulse_item.get("done", False))
    rem_done = bool(rem_item.get("completed", False))
    if pulse_done == rem_done:
        return "none", pulse_done
    if not isinstance(base_done_raw, bool):
        p_ts = max(parse_ts(pulse_item.get("completedAt")), parse_ts(pulse_item.get("updatedAt")))
        r_ts = max(parse_ts(rem_item.get("completionDate")), parse_ts(rem_item.get("lastModifiedDate")))
        return ("rem_set_done", pulse_done) if p_ts >= r_ts else (("pulse_done" if rem_done else "pulse_undone"), rem_done)
    if pulse_done != base_done_raw and rem_done == base_done_raw:
        return "rem_set_done", pulse_done
    if rem_done != base_done_raw and pulse_done == base_done_raw:
        return ("pulse_done" if rem_done else "pulse_undone"), rem_done
    return "rem_set_done", pulse_done


def _empty_summary(dry_run: bool, list_name: str) -> dict[str, Any]:
    return {
        "ok": True,
        "dryRun": dry_run,
        "listId": None,
        "listName": list_name,
        "createdInReminders": 0,
        "updatedInReminders": 0,
        "completedInReminders": 0,
        "reopenedInReminders": 0,
        "deletedInReminders": 0,
        "completedInPulse": 0,
        "reopenedInPulse": 0,
        "importedToPulse": 0,
        "anchorBackfilled": 0,
        "skippedHistoricalDone": 0,
        "refusedDeletes": 0,
        "warnings": [],
        "actions": [],
        "changes": 0,
    }


def _recreate_reminder(
    helper: Path,
    list_id: str,
    pulse_item: dict[str, Any],
    final_done: bool,
) -> tuple[dict[str, Any], str]:
    pid = str(pulse_item["id"])
    payload = {
        "anchorId": pid,
        "title": render_title(pulse_item),
        "notes": render_notes(pulse_item),
        "dueDate": normalize_due(pulse_item.get("dueDate")),
        "priority": map_pulse_priority(pulse_item.get("priority")),
        "completed": bool(final_done),
    }
    res = _run_helper(helper, [f"upsert", f"--list-id={list_id}"], payload=payload)
    return res["item"], payload["notes"]


def run_sync(
    *,
    todos_file: Path,
    todo_cli: Path,
    helper: Path,
    state_file: Path,
    lock_file: Path,
    log_file: Optional[Path],
    list_name: str = DEFAULT_LIST_NAME,
    list_id_override: Optional[str] = None,
    dry_run: bool = False,
    allow_mass_delete: bool = False,
    max_log_bytes: int = DEFAULT_MAX_LOG_BYTES,
) -> dict[str, Any]:
    lock_fd: Optional[int] = None
    if not dry_run:
        ensure_private_dir(lock_file.parent)
        lock_fd = os.open(str(lock_file), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        if lock_fd is not None and fcntl is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log_line(log_file, max_log_bytes, "INFO", "skip locked", dry_run=dry_run)
                skipped = _empty_summary(dry_run, list_name)
                skipped["skipped"] = "locked"
                return skipped

        summary = _empty_summary(dry_run, list_name)

        def record_action(kind: str, detail: dict[str, Any]) -> None:
            summary["actions"].append({"kind": kind, **detail})

        def warn(code: str, detail: str) -> None:
            msg = f"{code}: {detail}"
            summary["warnings"].append(msg)
            log_line(log_file, max_log_bytes, "WARN", msg, dry_run=dry_run)

        def persist() -> None:
            if not dry_run:
                save_state_atomic(state_file, state)

        state = load_state(state_file, list_name)
        if not todos_file.exists():
            if state.get("mappings"):
                raise SyncError(f"Todos file not found while active mappings exist: {todos_file}")
            todos_doc = {"schema": 1, "items": []}
        else:
            todos_doc = load_todos_doc(todos_file)
        pulse_by_id = {
            str(it["id"]): it
            for it in todos_doc["items"]
            if isinstance(it, dict) and is_valid_id(it.get("id"))
        }

        auth = _run_helper(helper, ["auth-status"])
        if not auth.get("authorized"):
            raise HelperError("not_authorized", f"Reminders status={auth.get('status')}")
        state["lastAuthStatus"] = str(auth.get("status") or "authorized")

        # Strict list selection: never silently hijack --list-name or fall back on explicit --list-id.
        cached_list_id = str(state.get("listId") or "").strip() or None
        cached_name = str(state.get("listName") or list_name)
        effective_list_name = list_name
        if list_id_override is not None:
            clean_override = list_id_override.strip()
            if not clean_override:
                raise SyncError("invalid_list_id: --list-id cannot be empty or whitespace")
            if state.get("mappings") and cached_list_id and cached_list_id != clean_override:
                raise SyncError("state_list_mismatch: --list-id differs from cached state listId with active mappings")
            list_id: Optional[str] = clean_override
            remote_resp = _run_helper(helper, ["list", f"--list-id={list_id}"])
            remote_items: list[dict[str, Any]] = list(remote_resp.get("items") or [])
            effective_list_name = str(remote_resp.get("listTitle") or state.get("listName") or list_name)
        else:
            if cached_name != list_name:
                if state.get("mappings"):
                    raise SyncError(f"state_list_mismatch: --list-name={list_name} differs from cached listName={cached_name}")
                list_id = None
            else:
                list_id = cached_list_id
            if list_id:
                try:
                    remote_resp = _run_helper(helper, ["list", f"--list-id={list_id}"])
                    remote_items = list(remote_resp.get("items") or [])
                except HelperError as err:
                    if err.code == "calendar_not_found":
                        list_id = None
                        remote_items = []
                    else:
                        raise
            if not list_id:
                ensure_args = ["ensure-list", f"--name={list_name}"]
                if cached_list_id and cached_name == list_name:
                    ensure_args.append(f"--preferred-list-id={cached_list_id}")
                if dry_run or (cached_list_id and state.get("mappings")):
                    # Avoid creating a brand-new empty list only to abort with list_drifted.
                    ensure_args.append("--no-create")
                ensured = _run_helper(helper, ensure_args)
                if ensured.get("multipleMatches"):
                    warn("multiple_lists", f"multiple lists named {list_name}")
                if ensured.get("found") and ensured.get("listId"):
                    cand_id = str(ensured["listId"]).strip()
                    if cached_list_id and cached_list_id != cand_id and state.get("mappings") and not ensured.get("preferredMatched"):
                        raise SyncError("list_drifted: cached listId missing and another same-name list exists; refusing silent drift")
                    list_id = cand_id
                    remote_resp = _run_helper(helper, ["list", f"--list-id={list_id}"])
                    remote_items = list(remote_resp.get("items") or [])
                elif cached_list_id and state.get("mappings"):
                    raise SyncError("list_drifted: cached listId missing while active mappings exist")
                elif dry_run:
                    summary["wouldEnsureList"] = True
                    list_id = None
                    remote_items = []
                else:
                    raise HelperError("list_unavailable", f"ensure-list did not return a valid listId for {list_name}")

        summary["listId"] = list_id
        summary["listName"] = effective_list_name
        if list_id and (cached_list_id != list_id or state.get("listName") != effective_list_name):
            state["listId"] = list_id
            state["listName"] = effective_list_name
            persist()

        rem_by_id: dict[str, dict[str, Any]] = {}
        rem_by_ext: dict[str, list[dict[str, Any]]] = {}
        rem_by_anchor: dict[str, list[dict[str, Any]]] = {}
        multi_anchor_pulse_ids: set[str] = set()
        for r in remote_items:
            if not isinstance(r, dict):
                continue
            rid = str(r.get("itemId") or "")
            if not rid:
                continue
            rem_by_id[rid] = r
            ext = str(r.get("externalId") or "")
            if ext:
                rem_by_ext.setdefault(ext, []).append(r)
            raw_a = raw_anchors(r.get("notes", ""))
            if len(raw_a) == 1:
                rem_by_anchor.setdefault(raw_a[0], []).append(r)
            elif len(raw_a) > 1:
                multi_anchor_pulse_ids.update(raw_a)
                warn("multi_anchor_item", f"rem={short_hash(rid)} anchors={len(raw_a)}")

        mappings: dict[str, dict[str, Any]] = state["mappings"]
        unlinked_ids: list[str] = list(state.get("unlinkedItemIds") or [])
        unlinked_set: set[str] = set(unlinked_ids)
        warned_orphans: list[str] = list(state.get("warnedOrphanIds") or [])
        warned_orphan_set: set[str] = set(warned_orphans)
        consumed_rem_ids: set[str] = set()

        # Pre-index reminderIds explicitly bound by active mappings so fallback matches never hijack them.
        bound_by_pid: dict[str, str] = {}
        for m_pid, m_val in mappings.items():
            if m_pid in pulse_by_id and isinstance(m_val, dict):
                m_rid = str(m_val.get("reminderId") or "")
                if m_rid and m_rid in rem_by_id:
                    bound_by_pid[m_pid] = m_rid

        # Pass 1: Pulse items -> Reminders / 3-way reconciliation.
        for pid, pulse_item in pulse_by_id.items():
            mapping = mappings.get(pid)
            if pid in multi_anchor_pulse_ids:
                # Preserve consumption of any valid bound reminder for this pid so Pass 3 never re-imports it.
                if pid in bound_by_pid:
                    consumed_rem_ids.add(bound_by_pid[pid])
                continue
            reserved_by_other = {rid for other_pid, rid in bound_by_pid.items() if other_pid != pid}
            rem = _match_remote(
                pid, mapping, rem_by_id, rem_by_ext, rem_by_anchor,
                consumed_rem_ids, reserved_by_other, log_file, max_log_bytes, dry_run,
            )

            if mapping is None and rem is None:
                if bool(pulse_item.get("done", False)):
                    summary["skippedHistoricalDone"] += 1
                    continue
                if dry_run:
                    summary["createdInReminders"] += 1
                    record_action("create_reminder", {"pulseId": pid})
                    continue
                if list_id is None:
                    raise HelperError("list_unavailable", "Missing listId during create")
                created_rem, written_notes = _recreate_reminder(helper, list_id, pulse_item, False)
                consumed_rem_ids.add(str(created_rem["itemId"]))
                mappings[pid] = _record_mapping(pulse_item, created_rem, False, written_notes)
                summary["createdInReminders"] += 1
                record_action("create_reminder", {"pulseId": pid})
                persist()
                continue

            if mapping is not None and rem is None:
                if bool(pulse_item.get("done", False)):
                    record_action("drop_stale_mapping_done", {"pulseId": pid})
                    if not dry_run:
                        mappings.pop(pid, None)
                        persist()
                    continue
                if dry_run:
                    summary["createdInReminders"] += 1
                    record_action("recreate_missing_reminder", {"pulseId": pid})
                    continue
                if list_id is None:
                    raise HelperError("list_unavailable", "Missing listId during recreate")
                created_rem, written_notes = _recreate_reminder(helper, list_id, pulse_item, False)
                consumed_rem_ids.add(str(created_rem["itemId"]))
                mappings[pid] = _record_mapping(pulse_item, created_rem, False, written_notes)
                summary["createdInReminders"] += 1
                record_action("recreate_missing_reminder", {"pulseId": pid})
                persist()
                continue

            assert rem is not None
            rem_id = str(rem["itemId"])
            rem_notes = normalize_multiline(rem.get("notes", ""))
            rem_raw_a = raw_anchors(rem_notes)
            if len(rem_raw_a) > 1 or (rem_raw_a and rem_raw_a != [pid]):
                warn("anchor_conflict", f"pulse={pid} rem={short_hash(rem_id)}")
                # Unlink stale mapping so next cycle can recover cleanly without permanent deadlock.
                if mapping is not None and not dry_run:
                    mappings.pop(pid, None)
                    persist()
                continue

            consumed_rem_ids.add(rem_id)

            if mapping is None:
                p_done = bool(pulse_item.get("done", False))
                r_done = bool(rem.get("completed", False))
                # Match intended crash-adoption semantics: trust Pulse if equal, else False.
                base_done_raw: Any = p_done if p_done == r_done else False
                warn("adopted_orphan_anchor", f"pulse={pid} rem={short_hash(rem_id)}")
            else:
                base_done_raw = mapping.get("lastSyncedDone")

            want_title = render_title(pulse_item)
            want_notes = render_notes(pulse_item)
            want_due = normalize_due(pulse_item.get("dueDate"))
            want_prio = map_pulse_priority(pulse_item.get("priority"))

            done_action, final_done = _resolve_done_direction(base_done_raw, pulse_item, rem)

            if mapping is None:
                title_changed = str(rem.get("title") or "") != want_title
                due_changed = normalize_due(rem.get("dueDate")) != want_due
                prio_changed = int(rem.get("priority", 0) or 0) != want_prio
                notes_changed = rem_notes != want_notes
            else:
                title_changed = mapping.get("lastPulseTitle") != want_title
                due_changed = mapping.get("lastPulseDueDate") != want_due
                prio_changed = mapping.get("lastPulsePriority") != want_prio
                notes_changed = mapping.get("lastPulseNotes") != want_notes

            missing_anchor = rem_raw_a != [pid]
            field_changed = title_changed or due_changed or prio_changed or notes_changed

            # Step 1: apply completion change to Pulse when Reminders drove the transition.
            effective_pulse_item = dict(pulse_item)
            if done_action == "pulse_done":
                if dry_run:
                    effective_pulse_item["done"] = True
                    effective_pulse_item["status"] = "done"
                else:
                    updated_p = pulse_cli_done(todo_cli, todos_file, pid)
                    effective_pulse_item = updated_p or {**effective_pulse_item, "done": True, "status": "done"}
                    # Persist baseline immediately so a Step 2 failure never flips user's action backwards.
                    if mapping is not None:
                        mapping["lastSyncedDone"] = True
                        persist()
                summary["completedInPulse"] += 1
                record_action("pulse_done", {"pulseId": pid})
                want_title = render_title(effective_pulse_item)
                want_notes = render_notes(effective_pulse_item)
                title_changed = (mapping.get("lastPulseTitle") if mapping else str(rem.get("title") or "")) != want_title
                notes_changed = (mapping.get("lastPulseNotes") if mapping else rem_notes) != want_notes
                field_changed = title_changed or due_changed or prio_changed or notes_changed
            elif done_action == "pulse_undone":
                reopen_status = "in_progress" if effective_pulse_item.get("dispatchedAt") else "todo"
                if dry_run:
                    effective_pulse_item["done"] = False
                    effective_pulse_item["status"] = reopen_status
                else:
                    updated_p = pulse_cli_undone(todo_cli, todos_file, pid)
                    effective_pulse_item = updated_p or {**effective_pulse_item, "done": False, "status": reopen_status}
                    if mapping is not None:
                        mapping["lastSyncedDone"] = False
                        persist()
                summary["reopenedInPulse"] += 1
                record_action("pulse_undone", {"pulseId": pid})
                want_title = render_title(effective_pulse_item)
                want_notes = render_notes(effective_pulse_item)
                title_changed = (mapping.get("lastPulseTitle") if mapping else str(rem.get("title") or "")) != want_title
                notes_changed = (mapping.get("lastPulseNotes") if mapping else rem_notes) != want_notes
                field_changed = title_changed or due_changed or prio_changed or notes_changed

            # Step 2: apply anchor restoration, completion, and field updates to Reminders.
            updated_rem = rem
            actual_written_notes = rem_notes
            item_dropped = False

            if dry_run:
                if missing_anchor:
                    summary["anchorBackfilled"] += 1
                    record_action("repair_anchor", {"pulseId": pid})
                if field_changed:
                    summary["updatedInReminders"] += 1
                    if done_action == "rem_set_done":
                        summary["completedInReminders" if final_done else "reopenedInReminders"] += 1
                    record_action("update_reminder", {"pulseId": pid, "doneAction": done_action})
                elif done_action == "rem_set_done":
                    key = "completedInReminders" if final_done else "reopenedInReminders"
                    summary[key] += 1
                    record_action("complete_reminder" if final_done else "reopen_reminder", {"pulseId": pid})
                continue

            if list_id is None:
                raise HelperError("list_unavailable", "Missing listId during update")

            if missing_anchor:
                try:
                    res = _run_helper(
                        helper,
                        ["bind-anchor", f"--list-id={list_id}"],
                        payload={"itemId": rem_id, "anchorId": pid},
                    )
                    updated_rem = res["item"]
                    actual_written_notes = normalize_multiline(updated_rem.get("notes", append_anchor(rem_notes, pid)))
                    summary["anchorBackfilled"] += 1
                    record_action("repair_anchor", {"pulseId": pid})
                    missing_anchor = False
                except HelperError as err:
                    if err.code == "item_not_found":
                        if final_done:
                            mappings.pop(pid, None)
                            record_action("drop_stale_mapping_done", {"pulseId": pid})
                            persist()
                            continue
                        created_rem, written_notes = _recreate_reminder(helper, list_id, effective_pulse_item, final_done)
                        consumed_rem_ids.add(str(created_rem["itemId"]))
                        mappings[pid] = _record_mapping(effective_pulse_item, created_rem, final_done, written_notes)
                        summary["createdInReminders"] += 1
                        record_action("recreate_missing_reminder", {"pulseId": pid})
                        persist()
                        continue
                    raise

            if field_changed:
                target_title = want_title if title_changed else str(updated_rem.get("title") or want_title)
                target_due = want_due if due_changed else normalize_due(updated_rem.get("dueDate"))
                raw_rem_prio = updated_rem.get("priority", want_prio)
                target_prio = want_prio if prio_changed else (int(raw_rem_prio) if raw_rem_prio in VALID_REM_PRIORITIES else want_prio)
                if notes_changed:
                    target_notes = merge_user_notes_with_pulse(
                        actual_written_notes,
                        mapping.get("lastPulseNotes") if mapping else None,
                        want_notes,
                        pid,
                    )
                else:
                    target_notes = actual_written_notes

                payload = {
                    "itemId": rem_id,
                    "anchorId": pid,
                    "title": target_title,
                    "notes": target_notes,
                    "dueDate": target_due,
                    "priority": target_prio,
                    "completed": bool(final_done),
                }
                try:
                    res = _run_helper(helper, ["upsert", f"--list-id={list_id}"], payload=payload)
                    updated_rem = res["item"]
                    actual_written_notes = target_notes
                    summary["updatedInReminders"] += 1
                    if done_action == "rem_set_done":
                        summary["completedInReminders" if final_done else "reopenedInReminders"] += 1
                    record_action("update_reminder", {"pulseId": pid, "doneAction": done_action})
                except HelperError as err:
                    if err.code == "item_not_found":
                        if final_done:
                            mappings.pop(pid, None)
                            record_action("drop_stale_mapping_done", {"pulseId": pid})
                            item_dropped = True
                            persist()
                        else:
                            created_rem, written_notes = _recreate_reminder(helper, list_id, effective_pulse_item, final_done)
                            consumed_rem_ids.add(str(created_rem["itemId"]))
                            updated_rem = created_rem
                            actual_written_notes = written_notes
                            summary["createdInReminders"] += 1
                            record_action("recreate_missing_reminder", {"pulseId": pid})
                    else:
                        raise
            elif done_action == "rem_set_done":
                try:
                    res = _run_helper(
                        helper,
                        [
                            "set-completed",
                            f"--list-id={list_id}",
                            f"--item-id={rem_id}",
                            f"--completed={'true' if final_done else 'false'}",
                            f"--require-anchor={pid}",
                        ],
                    )
                    updated_rem = res["item"]
                    summary["completedInReminders" if final_done else "reopenedInReminders"] += 1
                    record_action("complete_reminder" if final_done else "reopen_reminder", {"pulseId": pid})
                except HelperError as err:
                    if err.code == "item_not_found":
                        if final_done:
                            mappings.pop(pid, None)
                            record_action("drop_stale_mapping_done", {"pulseId": pid})
                            item_dropped = True
                            persist()
                        else:
                            created_rem, written_notes = _recreate_reminder(helper, list_id, effective_pulse_item, final_done)
                            consumed_rem_ids.add(str(created_rem["itemId"]))
                            updated_rem = created_rem
                            actual_written_notes = written_notes
                            summary["createdInReminders"] += 1
                            record_action("recreate_missing_reminder", {"pulseId": pid})
                    else:
                        raise

            if not item_dropped:
                new_mapping = _record_mapping(effective_pulse_item, updated_rem, final_done, actual_written_notes)
                needs_state_update = (
                    mapping is None
                    or done_action != "none"
                    or field_changed
                    or mapping.get("reminderId") != new_mapping["reminderId"]
                    or mapping.get("externalId") != new_mapping["externalId"]
                    or mapping.get("lastSyncedDone") != new_mapping["lastSyncedDone"]
                    or mapping.get("lastSyncedNotes") != new_mapping["lastSyncedNotes"]
                )
                if needs_state_update:
                    mappings[pid] = new_mapping
                    persist()

        # Pass 2: mapped Pulse items removed from todos.json (with mass-delete circuit breaker).
        removed_candidates: list[tuple[str, dict[str, Any]]] = []
        for pid in list(mappings.keys()):
            if pid in pulse_by_id:
                continue
            rem = _match_remote(
                pid, mappings[pid], rem_by_id, rem_by_ext, rem_by_anchor,
                consumed_rem_ids, set(bound_by_pid.values()), log_file, max_log_bytes, dry_run,
            )
            if rem is None:
                record_action("drop_mapping_removed", {"pulseId": pid})
                if not dry_run:
                    mappings.pop(pid, None)
                    persist()
                continue
            rem_id = str(rem["itemId"])
            consumed_rem_ids.add(rem_id)
            anchors = raw_anchors(rem.get("notes", ""))
            if anchors != [pid]:
                summary["refusedDeletes"] += 1
                warn("refused_delete_anchor_mismatch", f"pulse={pid} rem={short_hash(rem_id)}")
                record_action("refused_delete", {"pulseId": pid})
                if not dry_run:
                    if rem_id not in unlinked_set:
                        unlinked_ids.append(rem_id)
                        unlinked_set.add(rem_id)
                        state["unlinkedItemIds"] = unlinked_ids[-500:]
                    mappings.pop(pid, None)
                    persist()
                continue
            removed_candidates.append((pid, rem))

        if len(pulse_by_id) == 0 and len(removed_candidates) >= MASS_DELETE_THRESHOLD and not allow_mass_delete:
            raise SyncError(
                f"mass_delete_blocked: todos.json is empty while {len(removed_candidates)} reminders would be deleted; pass --allow-mass-delete to override"
            )

        for pid, rem in removed_candidates:
            rem_id = str(rem["itemId"])
            if dry_run:
                summary["deletedInReminders"] += 1
                record_action("delete_reminder", {"pulseId": pid})
                continue
            if list_id is None:
                raise HelperError("list_unavailable", "Missing listId during delete")
            try:
                _run_helper(
                    helper,
                    ["delete", f"--list-id={list_id}", f"--item-id={rem_id}", f"--require-anchor={pid}"],
                )
            except HelperError as err:
                if err.code != "item_not_found":
                    raise
            summary["deletedInReminders"] += 1
            record_action("delete_reminder", {"pulseId": pid})
            mappings.pop(pid, None)
            persist()

        # Pass 3: import manually created uncompleted reminders.
        for rem in remote_items:
            if not isinstance(rem, dict):
                continue
            rem_id = str(rem.get("itemId") or "")
            if not rem_id or rem_id in consumed_rem_ids or bool(rem.get("completed", False)) or rem_id in unlinked_set:
                continue
            anchors = raw_anchors(rem.get("notes", ""))
            if anchors:
                if rem_id not in warned_orphan_set:
                    warn("orphan_anchored_reminder", f"rem={short_hash(rem_id)} anchor={anchors[0]}")
                    if not dry_run:
                        warned_orphans.append(rem_id)
                        warned_orphan_set.add(rem_id)
                        state["warnedOrphanIds"] = warned_orphans[-500:]
                        persist()
                continue
            rem_title = clean_single_line(rem.get("title", ""), MAX_PULSE_TITLE_LEN)
            if not rem_title:
                continue
            rem_notes = normalize_multiline(rem.get("notes", ""))
            rem_due = normalize_due(rem.get("dueDate"))
            rem_prio = map_rem_priority(rem.get("priority", 0))

            if dry_run:
                summary["importedToPulse"] += 1
                summary["anchorBackfilled"] += 1
                record_action("import_to_pulse", {"remHash": short_hash(rem_id)})
                continue

            if list_id is None:
                raise HelperError("list_unavailable", "Missing listId during import")
            new_pid, created_item = pulse_cli_add(
                todo_cli,
                todos_file,
                title=rem_title,
                note=rem_notes,
                priority=rem_prio,
                due_date=rem_due,
            )
            if new_pid in mappings:
                warn("import_id_collision", f"pulse={new_pid} rem={short_hash(rem_id)}")
                continue
            summary["importedToPulse"] += 1
            record_action("import_to_pulse", {"remHash": short_hash(rem_id), "pulseId": new_pid})
            # Persist mapping right after add so transient bind-anchor failure never duplicates Pulse todo.
            mappings[new_pid] = _record_mapping(created_item, rem, False, rem_notes)
            persist()
            try:
                res = _run_helper(
                    helper,
                    ["bind-anchor", f"--list-id={list_id}"],
                    payload={"itemId": rem_id, "anchorId": new_pid},
                )
                updated_rem = res["item"]
                anchored_notes = normalize_multiline(updated_rem.get("notes", append_anchor(rem_notes, new_pid)))
                summary["anchorBackfilled"] += 1
                mappings[new_pid] = _record_mapping(created_item, updated_rem, False, anchored_notes)
                persist()
            except HelperError as err:
                warn("anchor_backfill_deferred", f"pulse={new_pid} code={err.code}")

        # Prune dead IDs from tracking lists only when inspecting the list they belong to.
        if not dry_run:
            pruned_unlinked = [rid for rid in state["unlinkedItemIds"] if rid in rem_by_id]
            pruned_warned = [rid for rid in state["warnedOrphanIds"] if rid in rem_by_id]
            if pruned_unlinked != state["unlinkedItemIds"] or pruned_warned != state["warnedOrphanIds"]:
                state["unlinkedItemIds"] = pruned_unlinked
                state["warnedOrphanIds"] = pruned_warned
                persist()

        summary["changes"] = len(
            [a for a in summary["actions"] if a["kind"] not in ("refused_delete", "drop_mapping_removed", "drop_stale_mapping_done")]
        )

        if not dry_run:
            state["lastSyncAt"] = now_iso()
            persist()

        if summary["changes"] or summary["warnings"]:
            log_line(
                log_file,
                max_log_bytes,
                "INFO",
                (
                    f"sync dry={dry_run} changes={summary['changes']} "
                    f"rem+{summary['createdInReminders']}/~{summary['updatedInReminders']}/-"
                    f"{summary['deletedInReminders']} done={summary['completedInReminders']}/"
                    f"{summary['reopenedInReminders']} pulse_done={summary['completedInPulse']}/"
                    f"{summary['reopenedInPulse']} import={summary['importedToPulse']} "
                    f"anchor={summary['anchorBackfilled']} warn={len(summary['warnings'])}"
                ),
                dry_run=dry_run,
            )
        return summary
    finally:
        if lock_fd is not None:
            if fcntl is not None:
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            os.close(lock_fd)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Bidirectional sync: Apple Reminders (Pulse待办) <-> Antigravity Pulse")
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check-auth", action="store_true", help="Pure read-only TCC status check (never prompts)")
    mode.add_argument("--dry-run", action="store_true", help="Plan sync actions without writing anything")
    mode.add_argument("--once", action="store_true", help="Execute one sync cycle")
    p.add_argument("--todos-file", type=Path, default=DEFAULT_TODOS_FILE)
    p.add_argument("--todo-cli", type=Path, default=DEFAULT_TODO_CLI)
    p.add_argument("--helper", type=Path, default=DEFAULT_HELPER)
    p.add_argument("--state-file", type=Path, default=DEFAULT_STATE_FILE)
    p.add_argument("--lock-file", type=Path, default=None)
    p.add_argument("--log-file", default=str(DEFAULT_LOG_FILE))
    p.add_argument("--list-name", default=DEFAULT_LIST_NAME)
    p.add_argument("--list-id", default=None)
    p.add_argument("--allow-mass-delete", action="store_true")
    p.add_argument("--max-log-bytes", type=int, default=DEFAULT_MAX_LOG_BYTES)
    p.add_argument("--json", dest="as_json", action="store_true", help="Print JSON summary to stdout")
    p.add_argument("--verbose", action="store_true", help="Print human summary even when 0 changes")
    return p


def main(argv: Optional[list[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    if args.check_auth:
        try:
            res = _run_helper(args.helper.expanduser(), ["auth-status"])
            print(json.dumps(res, ensure_ascii=False))
            return 0
        except (SyncError, OSError) as err:
            code = getattr(err, "code", "os_error")
            print(json.dumps({"ok": False, "error": code, "message": str(err)}, ensure_ascii=False))
            return 1

    state_file = args.state_file.expanduser()
    lock_file = args.lock_file.expanduser() if args.lock_file else state_file.with_name(f"{state_file.name}.lock")
    raw_log = (args.log_file or "").strip()
    log_file = Path(raw_log).expanduser() if raw_log else None
    max_log_bytes = max(1024, int(args.max_log_bytes))
    try:
        summary = run_sync(
            todos_file=args.todos_file.expanduser(),
            todo_cli=args.todo_cli.expanduser(),
            helper=args.helper.expanduser(),
            state_file=state_file,
            lock_file=lock_file,
            log_file=log_file,
            list_name=args.list_name,
            list_id_override=args.list_id,
            dry_run=bool(args.dry_run),
            allow_mass_delete=bool(args.allow_mass_delete),
            max_log_bytes=max_log_bytes,
        )
    except (SyncError, OSError) as err:
        try:
            log_line(log_file, max_log_bytes, "ERROR", str(err), dry_run=bool(args.dry_run))
        except OSError:
            pass
        if args.as_json:
            print(json.dumps({"ok": False, "error": str(err)}, ensure_ascii=False))
        else:
            print(f"pulse-reminders-sync error: {err}", file=sys.stderr)
        return 1

    if args.as_json:
        print(json.dumps(summary, ensure_ascii=False, indent=2))
    elif summary.get("skipped"):
        if args.dry_run or args.verbose:
            print(f"[SKIP] reason={summary['skipped']}")
    elif args.dry_run or args.verbose:
        print(
            f"[{'DRY-RUN' if args.dry_run else 'SYNC'}] changes={summary['changes']} "
            f"rem+{summary['createdInReminders']}/~{summary['updatedInReminders']}/-{summary['deletedInReminders']} "
            f"pulse_done={summary['completedInPulse']}/undone={summary['reopenedInPulse']} "
            f"import={summary['importedToPulse']} warn={len(summary['warnings'])}"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

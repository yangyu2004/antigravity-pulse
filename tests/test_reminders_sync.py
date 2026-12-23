#!/usr/bin/env python3
"""Offline unit tests for Pulse <-> Apple Reminders bidirectional sync engine."""
from __future__ import annotations

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows import compatibility
    fcntl = None  # type: ignore[assignment]
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
TOOLS_DIR = ROOT / "compat" / "reminders-sync"
sys.path.insert(0, str(TOOLS_DIR))
import sync_engine  # noqa: E402

REAL_TODO_CLI = ROOT / "compat" / "todo-cli.py"

MOCK_HELPER_CODE = r'''#!/usr/bin/env python3
import json
import os
import re
import sys
from pathlib import Path

DB_PATH = Path(os.environ["MOCK_REM_DB"])
ANCHOR_RE = re.compile(r"\[pulse:([a-zA-Z0-9_-]{4,64})\]")

def load_db():
    return json.loads(DB_PATH.read_text(encoding="utf-8"))

def save_db(db):
    DB_PATH.write_text(json.dumps(db, ensure_ascii=False, indent=2), encoding="utf-8")

def emit(obj, code=0):
    print(json.dumps(obj, ensure_ascii=False))
    raise SystemExit(code)

def parse_flags(args):
    out = {}
    i = 0
    while i < len(args):
        a = args[i]
        if a.startswith("--"):
            body = a[2:]
            if "=" in body:
                k, v = body.split("=", 1)
                out[k] = v
            elif i + 1 < len(args) and not args[i + 1].startswith("--"):
                out[body] = args[i + 1]
                i += 1
            else:
                out[body] = "true"
        i += 1
    return out

def raw_anchors(text):
    return [m.group(1) for m in ANCHOR_RE.finditer(text or "")]

def main():
    cmd = sys.argv[1]
    flags = parse_flags(sys.argv[2:])
    db = load_db()
    db["calls"].append({"cmd": cmd, "flags": flags})

    if cmd == "auth-status":
        save_db(db)
        emit({"ok": True, **db["auth"]})

    if cmd == "ensure-list":
        if flags.get("name") != "Pulse待办":
            save_db(db)
            emit({"ok": False, "error": "list_name_guard_failed", "message": "only Pulse待办 allowed"}, 2)
        if db.get("listExists"):
            pref = flags.get("preferred-list-id") or ""
            save_db(db)
            emit({
                "ok": True,
                "found": True,
                "created": False,
                "preferredMatched": (pref == db["listId"]) if pref else False,
                "listId": db["listId"],
                "listTitle": db["listTitle"],
            })
        if flags.get("no-create", "").lower() == "true":
            save_db(db)
            emit({"ok": True, "found": False, "created": False, "preferredMatched": False, "listId": None, "listTitle": "Pulse待办"})
        db["listExists"] = True
        save_db(db)
        emit({"ok": True, "found": True, "created": True, "preferredMatched": False, "listId": db["listId"], "listTitle": db["listTitle"]})

    if cmd == "list":
        if flags.get("list-id") != db["listId"] or not db.get("listExists"):
            save_db(db)
            emit({"ok": False, "error": "calendar_not_found", "message": "missing list"}, 3)
        save_db(db)
        emit({"ok": True, "listId": db["listId"], "listTitle": db["listTitle"], "items": db["items"]})

    if cmd == "bind-anchor":
        if flags.get("list-id") != db["listId"]:
            save_db(db)
            emit({"ok": False, "error": "calendar_guard_failed", "message": "wrong list"}, 2)
        payload = json.loads(sys.stdin.read())
        db["calls"][-1]["payload"] = payload
        if db.get("failNextBindAnchor"):
            db["failNextBindAnchor"] = False
            save_db(db)
            emit({"ok": False, "error": "save_failed", "message": "injected bind failure"}, 1)
        target = next((x for x in db["items"] if x["itemId"] == payload.get("itemId")), None)
        if target is None:
            save_db(db)
            emit({"ok": False, "error": "item_not_found", "message": "missing"}, 3)
        if raw_anchors(target.get("notes", "")):
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "already anchored"}, 2)
        existing_body = (target.get("notes") or "").strip()
        anchor_id = payload["anchorId"]
        target["notes"] = f"{existing_body}\n[pulse:{anchor_id}]" if existing_body else f"[pulse:{anchor_id}]"
        target["lastModifiedDate"] = "2026-12-22T12:00:00.000Z"
        save_db(db)
        emit({"ok": True, "bound": True, "item": target})

    if cmd == "upsert":
        if flags.get("list-id") != db["listId"]:
            save_db(db)
            emit({"ok": False, "error": "calendar_guard_failed", "message": "wrong list"}, 2)
        payload = json.loads(sys.stdin.read())
        db["calls"][-1]["payload"] = payload
        if db.get("failNextUpsert"):
            db["failNextUpsert"] = False
            save_db(db)
            emit({"ok": False, "error": "save_failed", "message": "injected upsert failure"}, 1)
        anchor_id = payload["anchorId"]
        if raw_anchors(payload.get("notes", "")) != [anchor_id]:
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "payload anchor invalid"}, 2)
        item_id = payload.get("itemId") or ""
        if item_id:
            target = next((x for x in db["items"] if x["itemId"] == item_id), None)
            if target is None:
                save_db(db)
                emit({"ok": False, "error": "item_not_found", "message": "missing"}, 3)
            if raw_anchors(target.get("notes", "")) != [anchor_id]:
                save_db(db)
                emit({"ok": False, "error": "anchor_guard_failed", "message": "target anchor missing or mismatch"}, 2)
            if type(payload.get("priority")) is not int or payload["priority"] not in (0, 1, 5, 9):
                save_db(db)
                emit({"ok": False, "error": "invalid_priority", "message": "explicit int priority required"}, 2)
            if type(payload.get("completed")) is not bool:
                save_db(db)
                emit({"ok": False, "error": "invalid_completed", "message": "explicit bool completed required"}, 2)
            target["title"] = payload["title"]
            target["notes"] = payload["notes"]
            target["priority"] = payload["priority"]
            if "dueDate" in payload:
                target["dueDate"] = payload["dueDate"]
            target["completed"] = payload["completed"]
            target["lastModifiedDate"] = "2026-12-22T12:00:00.000Z"
            save_db(db)
            emit({"ok": True, "created": False, "item": target})
        if any(anchor_id in raw_anchors(x.get("notes", "")) for x in db["items"]):
            save_db(db)
            emit({"ok": False, "error": "duplicate_anchor_exists", "message": "duplicate"}, 2)
        new_item = {
            "itemId": f"REM-{db['nextId']}",
            "externalId": f"EXT-{db['nextId']}",
            "listId": db["listId"],
            "listTitle": db["listTitle"],
            "title": payload["title"],
            "notes": payload["notes"],
            "dueDate": payload.get("dueDate"),
            "priority": payload["priority"],
            "completed": payload["completed"],
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        }
        db["nextId"] += 1
        db["items"].append(new_item)
        save_db(db)
        emit({"ok": True, "created": True, "item": new_item})

    if cmd == "set-completed":
        req_anchor = flags.get("require-anchor")
        if not req_anchor:
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "require-anchor mandatory"}, 2)
        if flags.get("list-id") != db["listId"]:
            save_db(db)
            emit({"ok": False, "error": "calendar_guard_failed", "message": "wrong list"}, 2)
        target = next((x for x in db["items"] if x["itemId"] == flags.get("item-id")), None)
        if target is None:
            save_db(db)
            emit({"ok": False, "error": "item_not_found", "message": "missing"}, 3)
        if raw_anchors(target.get("notes", "")) != [req_anchor]:
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "mismatch"}, 2)
        want = flags.get("completed", "").lower() == "true"
        changed = target["completed"] != want
        target["completed"] = want
        target["completionDate"] = "2026-12-22T12:05:00.000Z" if want else None
        target["lastModifiedDate"] = "2026-12-22T12:05:00.000Z"
        save_db(db)
        emit({"ok": True, "changed": changed, "item": target})

    if cmd == "delete":
        req_anchor = flags.get("require-anchor")
        if not req_anchor:
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "require-anchor missing"}, 2)
        if flags.get("list-id") != db["listId"]:
            save_db(db)
            emit({"ok": False, "error": "calendar_guard_failed", "message": "wrong list"}, 2)
        target = next((x for x in db["items"] if x["itemId"] == flags.get("item-id")), None)
        if target is None:
            save_db(db)
            emit({"ok": False, "error": "item_not_found", "message": "missing"}, 3)
        if raw_anchors(target.get("notes", "")) != [req_anchor]:
            save_db(db)
            emit({"ok": False, "error": "anchor_guard_failed", "message": "anchor mismatch"}, 2)
        db["items"] = [x for x in db["items"] if x["itemId"] != target["itemId"]]
        save_db(db)
        emit({"ok": True, "deletedItemId": target["itemId"], "anchorId": req_anchor})

    emit({"ok": False, "error": "unknown_command", "message": cmd}, 2)

if __name__ == "__main__":
    main()
'''


def make_pulse_item(
    item_id: str,
    title: str,
    *,
    done: bool = False,
    status: str = "todo",
    priority: str = "normal",
    due_date: str | None = None,
    note: str = "",
    reports: list[dict] | None = None,
    group: str = "测试",
    updated_at: str = "2026-12-22T10:00:00.000Z",
    completed_at: str | None = None,
) -> dict:
    return {
        "id": item_id,
        "title": title,
        "done": done,
        "status": "done" if done else status,
        "priority": priority,
        "group": group,
        "note": note,
        "dueDate": due_date,
        "source": "ai",
        "conversationId": None,
        "assigneeConversationId": None,
        "assigneeTitle": "",
        "dispatchedAt": None,
        "dispatchCount": 0,
        "reports": reports or [],
        "createdAt": updated_at,
        "updatedAt": updated_at,
        "completedAt": (completed_at or updated_at) if done else None,
    }


@unittest.skipIf(os.name == "nt", "POSIX / macOS Apple Reminders sync")
class TestSyncEngine(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.todos_file = self.root / "todos.json"
        self.state_file = self.root / "state" / "sync_state.json"
        self.lock_file = self.root / "state" / "sync_state.json.lock"
        self.log_file = self.root / "logs" / "sync.log"
        self.rem_db_file = self.root / "mock_rem.json"
        self.helper = self.root / "mock_helper.py"
        self.helper.write_text(MOCK_HELPER_CODE, encoding="utf-8")
        os.chmod(self.helper, 0o755)
        self.prev_env = os.environ.get("MOCK_REM_DB")
        os.environ["MOCK_REM_DB"] = str(self.rem_db_file)
        self.write_rem_db({
            "auth": {"status": "fullAccess", "authorized": True},
            "listExists": True,
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "nextId": 1,
            "items": [],
            "calls": [],
            "failNextBindAnchor": False,
            "failNextUpsert": False,
        })

    def tearDown(self) -> None:
        if self.prev_env is None:
            os.environ.pop("MOCK_REM_DB", None)
        else:
            os.environ["MOCK_REM_DB"] = self.prev_env
        self.tmp.cleanup()

    def write_todos(self, items: list[dict]) -> None:
        doc = {
            "schema": 1,
            "revision": 100,
            "updatedAt": "2026-12-22T10:00:00.000Z",
            "coordinator": {"conversationId": None, "title": "", "updatedAt": None},
            "items": items,
            "events": [],
        }
        self.todos_file.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")

    def read_todos(self) -> list[dict]:
        return json.loads(self.todos_file.read_text(encoding="utf-8"))["items"]

    def read_rem_db(self) -> dict:
        return json.loads(self.rem_db_file.read_text(encoding="utf-8"))

    def write_rem_db(self, db: dict) -> None:
        self.rem_db_file.write_text(json.dumps(db, ensure_ascii=False, indent=2), encoding="utf-8")

    def clear_helper_calls(self) -> None:
        db = self.read_rem_db()
        db["calls"] = []
        self.write_rem_db(db)

    def sync(self, dry_run: bool = False, max_log_bytes: int = 1024 * 1024, **kwargs) -> dict:
        return sync_engine.run_sync(
            todos_file=self.todos_file,
            todo_cli=REAL_TODO_CLI,
            helper=self.helper,
            state_file=self.state_file,
            lock_file=self.lock_file,
            log_file=self.log_file,
            dry_run=dry_run,
            max_log_bytes=max_log_bytes,
            **kwargs,
        )

    def test_01_initial_sync_skips_historical_done_and_pushes_active_fields(self) -> None:
        self.write_todos([
            make_pulse_item("hist0001", "历史完成1", done=True),
            make_pulse_item("hist0002", "历史完成2", done=True),
            make_pulse_item(
                "actv0001",
                "🚀 发布版本 v2",
                priority="high",
                due_date="2026-12-25",
                note="检查回滚方案",
                reports=[{"id": "r1", "at": "2026-12-22T09:00:00Z", "status": "todo", "author": "S1", "message": "已通过预检"}],
            ),
            make_pulse_item("actv0002", "低优无日期", priority="low", due_date=None),
            make_pulse_item("actv0003", "普通任务", priority="normal", status="review"),
            make_pulse_item("actv0004", "卡住任务", priority="high", status="blocked"),
        ])
        s1 = self.sync()
        self.assertEqual(s1["skippedHistoricalDone"], 2)
        self.assertEqual(s1["createdInReminders"], 4)
        db = self.read_rem_db()
        self.assertEqual(len(db["items"]), 4)
        by_anchor = {sync_engine.extract_anchors(x["notes"])[0]: x for x in db["items"]}
        self.assertEqual(by_anchor["actv0001"]["title"], "🚀 发布版本 v2")
        self.assertEqual(by_anchor["actv0001"]["priority"], 1)
        self.assertEqual(by_anchor["actv0001"]["dueDate"], "2026-12-25")
        self.assertIn("检查回滚方案", by_anchor["actv0001"]["notes"])
        self.assertIn("最新汇报（S1）：已通过预检", by_anchor["actv0001"]["notes"])
        self.assertTrue(by_anchor["actv0001"]["notes"].endswith("[pulse:actv0001]"))
        self.assertEqual(by_anchor["actv0002"]["priority"], 9)
        self.assertIsNone(by_anchor["actv0002"]["dueDate"])
        self.assertEqual(by_anchor["actv0003"]["priority"], 5)
        self.assertEqual(by_anchor["actv0003"]["title"], "[待验收] 普通任务")
        self.assertEqual(by_anchor["actv0004"]["title"], "[阻塞] 卡住任务")

        self.clear_helper_calls()
        s2 = self.sync()
        self.assertEqual(s2["changes"], 0)
        write_cmds = [c["cmd"] for c in self.read_rem_db()["calls"] if c["cmd"] not in ("auth-status", "list")]
        self.assertEqual(write_cmds, [])

    def test_02_status_prefix_idempotency(self) -> None:
        self.assertEqual(sync_engine.render_title({"title": "[阻塞] 修 Bug", "status": "blocked"}), "[阻塞] 修 Bug")
        self.assertEqual(sync_engine.render_title({"title": "[阻塞] [阻塞] 修 Bug", "status": "blocked"}), "[阻塞] 修 Bug")
        self.assertEqual(sync_engine.render_title({"title": "[待验收] 修 Bug", "status": "blocked"}), "[阻塞] 修 Bug")
        self.assertEqual(sync_engine.render_title({"title": "[阻塞] 修 Bug", "status": "review"}), "[待验收] 修 Bug")
        self.assertEqual(sync_engine.render_title({"title": "[阻塞] 修 Bug", "status": "todo"}), "[阻塞] 修 Bug")

    def test_03_pulse_update_fields_and_clear_due_date(self) -> None:
        self.write_todos([make_pulse_item("upd00001", "初版标题", priority="normal", due_date="2026-12-23", note="初版备注")])
        self.sync()
        self.write_todos([make_pulse_item("upd00001", "新版标题", priority="high", status="blocked", due_date=None, note="新版备注")])
        s = self.sync()
        self.assertEqual(s["updatedInReminders"], 1)
        rem = self.read_rem_db()["items"][0]
        self.assertEqual(rem["title"], "[阻塞] 新版标题")
        self.assertEqual(rem["priority"], 1)
        self.assertIsNone(rem["dueDate"])
        self.assertIn("新版备注", rem["notes"])
        self.assertTrue(rem["notes"].endswith("[pulse:upd00001]"))
        self.assertEqual(self.sync()["changes"], 0)

    def test_04_pulse_done_and_reopen_sync_to_reminders(self) -> None:
        self.write_todos([make_pulse_item("done0001", "待办 A")])
        self.sync()
        self.write_todos([make_pulse_item("done0001", "待办 A", done=True)])
        s1 = self.sync()
        self.assertEqual(s1["completedInReminders"], 1)
        self.assertTrue(self.read_rem_db()["items"][0]["completed"])
        self.assertEqual(self.sync()["changes"], 0)

        self.write_todos([make_pulse_item("done0001", "待办 A", done=False)])
        s2 = self.sync()
        self.assertEqual(s2["reopenedInReminders"], 1)
        self.assertFalse(self.read_rem_db()["items"][0]["completed"])
        self.assertEqual(self.sync()["changes"], 0)

    def test_05_reminders_check_and_uncheck_sync_to_pulse_via_official_cli(self) -> None:
        self.write_todos([make_pulse_item("rchk0001", "手机打勾测试")])
        self.sync()

        db = self.read_rem_db()
        db["items"][0]["completed"] = True
        db["items"][0]["completionDate"] = "2026-12-22T11:00:00.000Z"
        self.write_rem_db(db)

        s1 = self.sync()
        self.assertEqual(s1["completedInPulse"], 1)
        self.assertTrue(self.read_todos()[0]["done"])
        self.assertEqual(self.sync()["changes"], 0)

        db = self.read_rem_db()
        db["items"][0]["completed"] = False
        db["items"][0]["completionDate"] = None
        db["items"][0]["lastModifiedDate"] = "2026-12-22T11:05:00.000Z"
        self.write_rem_db(db)

        s2 = self.sync()
        self.assertEqual(s2["reopenedInPulse"], 1)
        self.assertFalse(self.read_todos()[0]["done"])
        self.assertEqual(self.sync()["changes"], 0)

    def test_06_import_manual_reminder_with_special_chars_and_bind_anchor(self) -> None:
        self.write_todos([])
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "MANUAL-1",
            "externalId": "EXT-M1",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "- 买牛奶🥛 Milk",
            "notes": "低脂\n2盒",
            "dueDate": "2026-12-28",
            "priority": 1,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        db["items"].append({
            "itemId": "MANUAL-DONE",
            "externalId": "EXT-MD",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "已完成勿导入",
            "notes": "",
            "dueDate": None,
            "priority": 5,
            "completed": True,
            "completionDate": "2026-12-22T09:00:00.000Z",
            "creationDate": "2026-12-22T08:00:00.000Z",
            "lastModifiedDate": "2026-12-22T09:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)

        s1 = self.sync()
        self.assertEqual(s1["importedToPulse"], 1)
        self.assertEqual(s1["anchorBackfilled"], 1)
        new_todo = self.read_todos()[0]
        self.assertEqual(new_todo["title"], "- 买牛奶🥛 Milk")
        self.assertEqual(new_todo["group"], "提醒事项")
        self.assertEqual(new_todo["source"], "manual")
        self.assertEqual(new_todo["priority"], "high")
        self.assertEqual(new_todo["dueDate"], "2026-12-28")
        self.assertEqual(new_todo["note"], "低脂 2盒")

        rem = next(x for x in self.read_rem_db()["items"] if x["itemId"] == "MANUAL-1")
        self.assertEqual(sync_engine.raw_anchors(rem["notes"]), [new_todo["id"]])
        self.assertIn("低脂\n2盒", rem["notes"])

        self.clear_helper_calls()
        s2 = self.sync()
        self.assertEqual(s2["changes"], 0)
        write_cmds = [c["cmd"] for c in self.read_rem_db()["calls"] if c["cmd"] not in ("auth-status", "list")]
        self.assertEqual(write_cmds, [])

    def test_07_import_bind_anchor_failure_recovers_without_duplicate(self) -> None:
        self.write_todos([])
        db = self.read_rem_db()
        db["failNextBindAnchor"] = True
        db["items"].append({
            "itemId": "MANUAL-RETRY",
            "externalId": "EXT-MR",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "回写重试测试",
            "notes": "",
            "dueDate": None,
            "priority": 9,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)

        s1 = self.sync()
        self.assertEqual(s1["importedToPulse"], 1)
        self.assertTrue(any("anchor_backfill_deferred" in w for w in s1["warnings"]))
        self.assertEqual(len(self.read_todos()), 1)
        self.assertEqual(self.read_todos()[0]["priority"], "low")

        s2 = self.sync()
        self.assertEqual(s2["importedToPulse"], 0)
        self.assertEqual(s2["anchorBackfilled"], 1)
        self.assertEqual(len(self.read_todos()), 1)
        pid = self.read_todos()[0]["id"]
        self.assertEqual(sync_engine.raw_anchors(self.read_rem_db()["items"][0]["notes"]), [pid])
        self.assertEqual(self.sync()["changes"], 0)

    def test_08_pulse_remove_deletes_only_exact_anchored_reminder(self) -> None:
        self.write_todos([
            make_pulse_item("abcd", "短ID任务"),
            make_pulse_item("abcdef", "长ID任务"),
        ])
        self.sync()
        self.write_todos([make_pulse_item("abcdef", "长ID任务")])
        s = self.sync()
        self.assertEqual(s["deletedInReminders"], 1)
        rem_items = self.read_rem_db()["items"]
        self.assertEqual(len(rem_items), 1)
        self.assertEqual(sync_engine.raw_anchors(rem_items[0]["notes"]), ["abcdef"])
        self.assertEqual(self.sync()["changes"], 0)

    def test_09_pulse_remove_refuses_delete_without_matching_anchor_and_avoids_zombie(self) -> None:
        self.write_todos([make_pulse_item("safe0001", "防误删测试")])
        self.sync()
        db = self.read_rem_db()
        db["items"][0]["notes"] = "用户保留的个人笔记"
        self.write_rem_db(db)
        self.write_todos([])

        s1 = self.sync()
        self.assertEqual(s1["deletedInReminders"], 0)
        self.assertEqual(s1["refusedDeletes"], 1)
        self.assertEqual(len(self.read_rem_db()["items"]), 1)

        s2 = self.sync()
        self.assertEqual(s2["importedToPulse"], 0)
        self.assertEqual(len(self.read_todos()), 0)

    def test_10_orphan_anchored_reminder_not_reimported_and_warn_deduped(self) -> None:
        self.write_todos([])
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "ORPHAN-1",
            "externalId": "EXT-O1",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "孤儿锚点任务",
            "notes": "旧笔记\n[pulse:gone9999]",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        s1 = self.sync()
        self.assertEqual(s1["importedToPulse"], 0)
        self.assertTrue(any("orphan_anchored_reminder" in w for w in s1["warnings"]))
        s2 = self.sync()
        self.assertEqual(s2["warnings"], [])

    def test_11_crash_adoption_avoids_duplicate_reminder(self) -> None:
        self.write_todos([make_pulse_item("adpt0001", "崩溃恢复任务")])
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "EXISTING-1",
            "externalId": "EXT-E1",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "崩溃恢复任务",
            "notes": "[pulse:adpt0001]",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        s = self.sync()
        self.assertEqual(s["createdInReminders"], 0)
        self.assertEqual(len(self.read_rem_db()["items"]), 1)
        self.assertEqual(self.sync()["changes"], 0)

    def test_12_conflict_concurrent_checkoff_and_metadata_edit_preserves_both(self) -> None:
        self.write_todos([make_pulse_item("conf0001", "原标题", note="原备注", due_date="2026-12-24")])
        self.sync()
        db = self.read_rem_db()
        db["items"][0]["completed"] = True
        db["items"][0]["completionDate"] = "2026-12-22T12:00:00.000Z"
        self.write_rem_db(db)
        self.write_todos([make_pulse_item("conf0001", "更新后标题", note="更新后备注", due_date="2026-12-29")])

        s = self.sync()
        self.assertEqual(s["completedInPulse"], 1)
        self.assertEqual(s["updatedInReminders"], 1)
        self.assertTrue(self.read_todos()[0]["done"])
        rem = self.read_rem_db()["items"][0]
        self.assertTrue(rem["completed"])
        self.assertEqual(rem["title"], "更新后标题")
        self.assertEqual(rem["dueDate"], "2026-12-29")
        self.assertIn("更新后备注", rem["notes"])
        self.assertEqual(self.sync()["changes"], 0)

    def test_13_conflict_pulse_done_and_user_note_preserves_user_note(self) -> None:
        self.write_todos([make_pulse_item("conf0002", "写报告", note="初稿")])
        self.sync()
        db = self.read_rem_db()
        db["items"][0]["notes"] = "初稿\n手机补充的一行\n[pulse:conf0002]"
        self.write_rem_db(db)
        self.write_todos([make_pulse_item("conf0002", "写报告", note="初稿", done=True)])
        s = self.sync()
        self.assertEqual(s["completedInReminders"], 1)
        self.assertIn("手机补充的一行", self.read_rem_db()["items"][0]["notes"])

        self.write_todos([make_pulse_item("conf0002", "写报告", note="终稿", done=True)])
        self.sync()
        notes = self.read_rem_db()["items"][0]["notes"]
        self.assertIn("终稿", notes)
        self.assertIn("手机补充的一行", notes)
        self.assertEqual(self.sync()["changes"], 0)

    def test_14_conflict_corrupt_baseline_uses_newer_timestamp(self) -> None:
        self.write_todos([make_pulse_item("conf0003", "时间戳仲裁", done=False, updated_at="2026-12-22T10:00:00.000Z")])
        self.sync()
        state = json.loads(self.state_file.read_text(encoding="utf-8"))
        state["mappings"]["conf0003"]["lastSyncedDone"] = "invalid"
        self.state_file.write_text(json.dumps(state), encoding="utf-8")
        db = self.read_rem_db()
        db["items"][0]["completed"] = True
        db["items"][0]["completionDate"] = "2026-12-22T15:00:00.000Z"
        self.write_rem_db(db)
        s = self.sync()
        self.assertEqual(s["completedInPulse"], 1)
        self.assertTrue(self.read_todos()[0]["done"])

    def test_15_dry_run_zero_disk_writes_and_accurate_preview(self) -> None:
        db = self.read_rem_db()
        db["listExists"] = False
        db["items"].append({
            "itemId": "DRY-MANUAL",
            "externalId": "EXT-DM",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "演练导入",
            "notes": "",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        self.write_todos([make_pulse_item("dry00001", "演练任务")])

        s = self.sync(dry_run=True)
        self.assertTrue(s["wouldEnsureList"])
        self.assertEqual(s["createdInReminders"], 1)
        self.assertFalse(self.state_file.exists())
        self.assertFalse(self.lock_file.exists())
        self.assertFalse(self.log_file.exists())
        self.assertFalse(self.read_rem_db()["listExists"])
        write_cmds = [c["cmd"] for c in self.read_rem_db()["calls"] if c["cmd"] in ("upsert", "bind-anchor", "set-completed", "delete")]
        self.assertEqual(write_cmds, [])

        # With existing list, dry-run import counts anchorBackfilled and blocked->done predicts update_reminder.
        db = self.read_rem_db()
        db["listExists"] = True
        self.write_rem_db(db)
        s2 = self.sync(dry_run=True)
        self.assertEqual(s2["importedToPulse"], 1)
        self.assertEqual(s2["anchorBackfilled"], 1)

    def test_16_flock_prevents_reentrant_run_and_state_is_0600_atomic(self) -> None:
        self.write_todos([make_pulse_item("lock0001", "锁测试")])
        self.lock_file.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(self.lock_file), os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            res = self.sync()
            self.assertEqual(res.get("skipped"), "locked")
            self.assertFalse(self.state_file.exists())
            # Also verify CLI --once --verbose handles skipped cleanly without KeyError.
            proc = subprocess.run(
                [sys.executable, str(TOOLS_DIR / "sync_engine.py"), "--once", "--verbose",
                 "--todos-file", str(self.todos_file), "--todo-cli", str(REAL_TODO_CLI),
                 "--helper", str(self.helper), "--state-file", str(self.state_file),
                 "--lock-file", str(self.lock_file), "--log-file", ""],
                capture_output=True, encoding="utf-8", timeout=10,
                env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("SKIP", proc.stdout)
        finally:
            fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)

        res2 = self.sync()
        self.assertEqual(res2["createdInReminders"], 1)
        self.assertEqual(stat.S_IMODE(self.state_file.stat().st_mode), 0o600)
        self.assertEqual(list(self.state_file.parent.glob("*.tmp")), [])

    def test_17_corrupt_todos_or_state_aborts_without_deleting(self) -> None:
        self.write_todos([make_pulse_item("keep0001", "受保护任务")])
        self.sync()
        self.todos_file.write_text("{corrupt", encoding="utf-8")
        with self.assertRaises(sync_engine.SyncError):
            self.sync()
        self.assertEqual(len(self.read_rem_db()["items"]), 1)

        self.write_todos([make_pulse_item("keep0001", "受保护任务")])
        self.state_file.write_text("{corrupt", encoding="utf-8")
        with self.assertRaises(sync_engine.SyncError):
            self.sync()
        self.assertEqual(len(self.read_rem_db()["items"]), 1)

    def test_18_missing_reminder_recreated_for_active_dropped_for_done(self) -> None:
        self.write_todos([
            make_pulse_item("miss0001", "活跃丢失"),
            make_pulse_item("miss0002", "完成丢失"),
        ])
        self.sync()
        db = self.read_rem_db()
        db["items"] = []
        self.write_rem_db(db)
        self.write_todos([
            make_pulse_item("miss0001", "活跃丢失", done=False),
            make_pulse_item("miss0002", "完成丢失", done=True),
        ])
        s = self.sync()
        self.assertEqual(s["createdInReminders"], 1)
        self.assertEqual(sync_engine.raw_anchors(self.read_rem_db()["items"][0]["notes"]), ["miss0001"])
        self.assertNotIn("miss0002", json.loads(self.state_file.read_text(encoding="utf-8"))["mappings"])

    def test_19_log_truncation_keeps_size_bounded_and_0600(self) -> None:
        self.log_file.parent.mkdir(parents=True, exist_ok=True)
        self.log_file.write_bytes(("x" * 100 + "\n").encode("utf-8") * 40)
        sync_engine.log_line(self.log_file, 1024, "INFO", "after_trunc")
        self.assertLess(self.log_file.stat().st_size, 1024)
        self.assertEqual(stat.S_IMODE(self.log_file.stat().st_mode), 0o600)
        content = self.log_file.read_text(encoding="utf-8")
        self.assertIn("[log truncated due to size limit]", content)
        self.assertIn("after_trunc", content)

    def test_20_real_helper_guards_without_tcc_prompt(self) -> None:
        if sys.platform != "darwin":
            self.skipTest("macOS Swift EventKit helper only runs on darwin")
        candidates = [
            TOOLS_DIR / "bin" / "PulseRemindersSync.app" / "Contents" / "MacOS" / "PulseRemindersSync",
            Path.home() / "Library" / "Application Support" / "PulseRemindersSync" / "PulseRemindersSync.app" / "Contents" / "MacOS" / "PulseRemindersSync",
        ]
        real_helper = next((p for p in candidates if p.is_file()), None)
        built_tmp = None
        if real_helper is None:
            if shutil.which("swiftc") is None:
                self.skipTest("swiftc not available to build EventKit helper")
            built_tmp = tempfile.TemporaryDirectory()
            self.addCleanup(built_tmp.cleanup)
            app_out = Path(built_tmp.name) / "PulseRemindersSync.app"
            build_proc = subprocess.run(
                ["bash", str(TOOLS_DIR / "build.sh")],
                env={**os.environ, "PULSE_REMINDERS_APP_OUT": str(app_out)},
                capture_output=True, text=True, timeout=60,
            )
            self.assertEqual(build_proc.returncode, 0, build_proc.stderr)
            real_helper = app_out / "Contents" / "MacOS" / "PulseRemindersSync"
        p_auth = subprocess.run([str(real_helper), "auth-status"], capture_output=True, text=True, timeout=10)
        self.assertEqual(p_auth.returncode, 0)
        auth_obj = json.loads(p_auth.stdout)
        self.assertTrue(auth_obj.get("ok"))
        self.assertIn(auth_obj.get("status"), ("notDetermined", "denied", "restricted", "writeOnly", "fullAccess", "authorized"))
        p_list = subprocess.run([str(real_helper), "ensure-list", "--name=个人"], capture_output=True, text=True, timeout=10)
        self.assertEqual(p_list.returncode, 2)
        self.assertEqual(json.loads(p_list.stdout).get("error"), "list_name_guard_failed")
        p_del = subprocess.run([str(real_helper), "delete", "--list-id=FAKE", "--item-id=FAKE"], capture_output=True, text=True, timeout=10)
        self.assertEqual(p_del.returncode, 2)
        self.assertEqual(json.loads(p_del.stdout).get("error"), "anchor_guard_failed")
        p_sc = subprocess.run([str(real_helper), "set-completed", "--list-id=FAKE", "--item-id=FAKE", "--completed=true"], capture_output=True, text=True, timeout=10)
        self.assertEqual(p_sc.returncode, 2)
        self.assertEqual(json.loads(p_sc.stdout).get("error"), "anchor_guard_failed")

    def test_21_orphan_adoption_pulse_done_rem_active_does_not_reopen_pulse(self) -> None:
        self.write_todos([make_pulse_item("doneadpt", "已完成孤儿任务", done=True)])
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "REM-ORPH-DONE",
            "externalId": "EXT-OD",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "已完成孤儿任务",
            "notes": "[pulse:doneadpt]",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        s = self.sync()
        self.assertEqual(s["reopenedInPulse"], 0)
        self.assertEqual(s["completedInReminders"], 1)
        self.assertTrue(self.read_todos()[0]["done"])
        self.assertTrue(self.read_rem_db()["items"][0]["completed"])

    def test_22_step1_persists_baseline_before_step2_failure(self) -> None:
        self.write_todos([make_pulse_item("step0001", "阻塞中任务", status="blocked")])
        self.sync()
        db = self.read_rem_db()
        db["items"][0]["completed"] = True
        db["items"][0]["completionDate"] = "2026-12-22T12:00:00.000Z"
        db["failNextUpsert"] = True
        self.write_rem_db(db)

        with self.assertRaises(sync_engine.HelperError):
            self.sync()
        self.assertTrue(self.read_todos()[0]["done"])
        state = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertTrue(state["mappings"]["step0001"]["lastSyncedDone"])

        # User unchecks before retry -> must reopen Pulse, NOT force Reminder back to completed!
        db = self.read_rem_db()
        db["items"][0]["completed"] = False
        db["items"][0]["completionDate"] = None
        self.write_rem_db(db)
        s2 = self.sync()
        self.assertEqual(s2["reopenedInPulse"], 1)
        self.assertFalse(self.read_todos()[0]["done"])

    def test_23_anchor_conflict_unlinks_stale_mapping_without_double_consume(self) -> None:
        self.write_todos([
            make_pulse_item("bad20002", "脏映射"),
            make_pulse_item("own10001", "真实归属"),
        ])
        self.sync()
        state = json.loads(self.state_file.read_text(encoding="utf-8"))
        own_rem_id = state["mappings"]["own10001"]["reminderId"]
        state["mappings"]["bad20002"]["reminderId"] = own_rem_id
        self.state_file.write_text(json.dumps(state), encoding="utf-8")

        s1 = self.sync()
        self.assertTrue(any("anchor_conflict" in w for w in s1["warnings"]))
        state_after = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertNotIn("bad20002", state_after["mappings"])
        self.assertIn("own10001", state_after["mappings"])

        # Next cycle cleanly re-adopts bad20002's real reminder via anchor without creating a duplicate.
        s2 = self.sync()
        self.assertEqual(s2["createdInReminders"], 0)
        self.assertEqual(len(self.read_rem_db()["items"]), 2)
        anchors = {sync_engine.raw_anchors(r["notes"])[0] for r in self.read_rem_db()["items"]}
        self.assertEqual(anchors, {"own10001", "bad20002"})
        state_final = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertNotEqual(state_final["mappings"]["bad20002"]["reminderId"], own_rem_id)
        self.assertEqual(state_final["mappings"]["own10001"]["reminderId"], own_rem_id)

    def test_24_list_name_and_list_id_mismatch_guards(self) -> None:
        self.write_todos([make_pulse_item("lst00001", "列表锁测试")])
        self.sync()
        with self.assertRaises(sync_engine.SyncError):
            self.sync(list_name="其他列表")
        with self.assertRaises(sync_engine.SyncError):
            self.sync(list_id_override="WRONG-LIST-ID")

    def test_25_set_completed_item_not_found_recovery(self) -> None:
        # Simulate disappearing reminder between list and set-completed via delete before next run isn't needed;
        # directly test helper missing on active vs done via monkeypatch on _run_helper.
        self.write_todos([make_pulse_item("race0001", "并发删除")])
        self.sync()
        self.write_todos([make_pulse_item("race0001", "并发删除", done=True)])
        orig = sync_engine._run_helper

        def patched(helper, args, payload=None, timeout=30):
            if args and args[0] == "set-completed":
                raise sync_engine.HelperError("item_not_found", "gone", exit_code=3)
            return orig(helper, args, payload=payload, timeout=timeout)

        sync_engine._run_helper = patched
        try:
            s = self.sync()
        finally:
            sync_engine._run_helper = orig
        self.assertTrue(any(a["kind"] == "drop_stale_mapping_done" for a in s["actions"]))
        self.assertNotIn("race0001", json.loads(self.state_file.read_text(encoding="utf-8"))["mappings"])

    def test_26_mass_delete_circuit_breaker(self) -> None:
        self.write_todos([make_pulse_item(f"mass{i:04d}", f"任务{i}") for i in range(10)])
        self.sync()
        self.write_todos([])
        with self.assertRaises(sync_engine.SyncError) as ctx:
            self.sync()
        self.assertIn("mass_delete_blocked", str(ctx.exception))
        self.assertEqual(len(self.read_rem_db()["items"]), 10)

    def test_27_duplicate_same_anchor_in_single_note_rejected(self) -> None:
        self.assertEqual(sync_engine.raw_anchors("[pulse:abcd]\n[pulse:abcd]"), ["abcd", "abcd"])
        self.write_todos([make_pulse_item("dupa0001", "重复锚点测试")])
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "REM-DUPA",
            "externalId": "EXT-DA",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "重复锚点测试",
            "notes": "[pulse:dupa0001]\n[pulse:dupa0001]",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        s = self.sync()
        self.assertTrue(any("multi_anchor_item" in w for w in s["warnings"]))

    def test_28_check_auth_missing_helper_returns_json(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(TOOLS_DIR / "sync_engine.py"), "--check-auth", "--helper", str(self.root / "nonexistent")],
            capture_output=True, encoding="utf-8", timeout=10,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
        )
        self.assertEqual(proc.returncode, 1)
        obj = json.loads(proc.stdout)
        self.assertFalse(obj.get("ok"))

    def test_29_blocked_to_done_dry_run_predicts_update_reminder(self) -> None:
        self.write_todos([make_pulse_item("btd00001", "阻塞转完成", status="blocked")])
        self.sync()
        db = self.read_rem_db()
        db["items"][0]["completed"] = True
        db["items"][0]["completionDate"] = "2026-12-22T12:00:00.000Z"
        self.write_rem_db(db)
        s = self.sync(dry_run=True)
        self.assertEqual(s["completedInPulse"], 1)
        self.assertEqual(s["updatedInReminders"], 1)

    def test_30_fallback_match_does_not_hijack_other_active_binding(self) -> None:
        self.write_todos([
            make_pulse_item("p1aa0001", "任务1"),
            make_pulse_item("p2bb0002", "任务2"),
        ])
        self.sync()
        state = json.loads(self.state_file.read_text(encoding="utf-8"))
        r2_id = state["mappings"]["p2bb0002"]["reminderId"]
        # Remove p1's mapping & overwrite r2's anchor with [pulse:p1aa0001] while p1 precedes p2.
        state["mappings"].pop("p1aa0001")
        self.state_file.write_text(json.dumps(state), encoding="utf-8")
        db = self.read_rem_db()
        for r in db["items"]:
            if r["itemId"] == r2_id:
                r["notes"] = "[pulse:p1aa0001]"
        self.write_rem_db(db)

        s = self.sync()
        # p1 must NOT hijack r2 (reserved by active p2); p2 cleanly detects anchor_conflict & unlinks r2.
        self.assertTrue(any("anchor_conflict" in w for w in s["warnings"]))
        state_after = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertNotIn("p2bb0002", state_after["mappings"])

    def test_31_multi_anchor_does_not_reimport_legit_bound_unanchored_reminder(self) -> None:
        self.write_todos([make_pulse_item("mul10001", "正常主任务")])
        self.sync()
        db = self.read_rem_db()
        # Legitimate bound reminder temporarily missing anchor + unrelated duplicate-anchor reminder.
        db["items"][0]["notes"] = "主任务备注"
        db["items"].append({
            "itemId": "REM-DUP-OTHER",
            "externalId": "EXT-DO",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "异常重复锚点项",
            "notes": "[pulse:mul10001]\n[pulse:mul10001]",
            "dueDate": None,
            "priority": 5,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-22T10:00:00.000Z",
            "lastModifiedDate": "2026-12-22T10:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)
        s = self.sync()
        self.assertEqual(s["importedToPulse"], 0)
        self.assertEqual(len(self.read_todos()), 1)

    def test_32_list_id_override_whitespace_and_preserves_remote_title(self) -> None:
        self.write_todos([])
        with self.assertRaises(sync_engine.SyncError):
            self.sync(list_id_override="   ")
        self.sync(list_id_override="LIST-PULSE-1", list_name="错误入参名")
        state = json.loads(self.state_file.read_text(encoding="utf-8"))
        self.assertEqual(state["listName"], "Pulse待办")

    def test_33_fresh_install_missing_todos_file_allows_enable_and_import_while_protecting_active_mappings(self) -> None:
        # 1) Fresh install: todos.json does not exist yet on disk, no mappings -> dry-run & import succeed!
        self.assertFalse(self.todos_file.exists())
        db = self.read_rem_db()
        db["items"].append({
            "itemId": "REM-FRESH-1",
            "externalId": "EXT-F1",
            "listId": "LIST-PULSE-1",
            "listTitle": "Pulse待办",
            "title": "手机新建的首条提醒",
            "notes": "",
            "dueDate": "2026-12-25",
            "priority": 1,
            "completed": False,
            "completionDate": None,
            "creationDate": "2026-12-23T01:00:00.000Z",
            "lastModifiedDate": "2026-12-23T01:00:00.000Z",
            "hasAlarms": False,
        })
        self.write_rem_db(db)

        dry = self.sync(dry_run=True)
        self.assertEqual(dry["importedToPulse"], 1)
        self.assertFalse(self.todos_file.exists())

        real = self.sync()
        self.assertEqual(real["importedToPulse"], 1)
        self.assertTrue(self.todos_file.exists())
        self.assertEqual(self.read_todos()[0]["title"], "手机新建的首条提醒")

        # 2) Once active mappings exist, an accidentally deleted todos.json MUST abort rather than wiping remote reminders.
        self.todos_file.unlink()
        with self.assertRaises(sync_engine.SyncError) as ctx:
            self.sync()
        self.assertIn("active mappings exist", str(ctx.exception))
        self.assertEqual(len(self.read_rem_db()["items"]), 1)


class TestManageRemindersCli(unittest.TestCase):
    def test_manage_py_reminders_status_returns_valid_json_even_under_cp1252(self) -> None:
        with tempfile.TemporaryDirectory() as tmp_home:
            # Simulate legacy Windows cp1252 stdout pipe to ensure _print_utf8 never raises UnicodeEncodeError
            env = {**os.environ, "HOME": tmp_home, "USERPROFILE": tmp_home, "PYTHONIOENCODING": "cp1252"}
            proc = subprocess.run(
                [sys.executable, str(ROOT / "manage.py"), "reminders", "status"],
                capture_output=True, encoding="utf-8", timeout=15, env=env,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["supported"], sys.platform == "darwin")
            self.assertFalse(payload["appInstalled"])
            self.assertEqual(payload["listName"], "Pulse待办")
            self.assertEqual(payload["mappedCount"], 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)

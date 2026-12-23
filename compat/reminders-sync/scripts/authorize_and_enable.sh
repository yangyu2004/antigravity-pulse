#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Apple Reminders 双向同步仅支持 macOS。" >&2
  exit 1
fi

BASE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUNTIME_DIR="${HOME}/Library/Application Support/PulseRemindersSync"
RUNTIME_APP="${RUNTIME_DIR}/PulseRemindersSync.app"
RUNTIME_BIN="${RUNTIME_APP}/Contents/MacOS/PulseRemindersSync"
RUNTIME_ENGINE="${RUNTIME_DIR}/sync_engine.py"
RUNTIME_STATE_DIR="${RUNTIME_DIR}/state"
RUNTIME_STATE_FILE="${RUNTIME_STATE_DIR}/sync_state.json"
RUNTIME_LOG_DIR="${RUNTIME_DIR}/logs"
RUNTIME_LOG_FILE="${RUNTIME_LOG_DIR}/sync.log"
BUILD_STAGING_APP="${RUNTIME_DIR}/.build/PulseRemindersSync.app"
UID_NUM="$(id -u)"

PYTHON_BIN="/opt/homebrew/bin/python3"
if [[ ! -x "${PYTHON_BIN}" ]]; then
  PYTHON_BIN="$(command -v python3 || true)"
fi
if [[ -z "${PYTHON_BIN}" || ! -x "${PYTHON_BIN}" ]]; then
  echo "未找到可执行的 python3。" >&2
  exit 1
fi

# Preserve any existing LaunchAgent label / TCC CFBundleIdentifier pointing to PulseRemindersSync across disable -> enable.
DETECTED_INFO="$("${PYTHON_BIN}" - "${HOME}/Library/LaunchAgents" "${RUNTIME_BIN}" "${RUNTIME_APP}/Contents/Info.plist" <<'PY'
import plistlib, sys
from pathlib import Path

agents_dir = Path(sys.argv[1])
target_bin = sys.argv[2]
info_plist = Path(sys.argv[3])
found_label = ""
found_plist = ""
if agents_dir.is_dir():
    for plist_file in sorted(agents_dir.glob("*.plist")):
        try:
            with plist_file.open("rb") as fh:
                doc = plistlib.load(fh)
            args = doc.get("ProgramArguments") or []
            label = (doc.get("Label") or "").strip()
            if isinstance(args, list) and args and args[0] == target_bin and label:
                found_label = label
                found_plist = str(plist_file)
                break
        except Exception:
            continue
if not found_label and info_plist.is_file():
    try:
        with info_plist.open("rb") as fh:
            info_doc = plistlib.load(fh)
        bid = (info_doc.get("CFBundleIdentifier") or "").strip()
        if bid:
            found_label = bid
    except Exception:
        pass
print(f"{found_label}\t{found_plist}")
PY
)"
DETECTED_LABEL="${DETECTED_INFO%%$'\t'*}"
DETECTED_PLIST="${DETECTED_INFO#*$'\t'}"

LABEL="${PULSE_REMINDERS_BUNDLE_ID:-${DETECTED_LABEL:-com.antigravity.pulse.reminders-sync}}"
PLIST_DST="${HOME}/Library/LaunchAgents/${LABEL}.plist"

mkdir -p "${RUNTIME_DIR}" "${RUNTIME_STATE_DIR}" "${RUNTIME_LOG_DIR}" "${HOME}/Library/LaunchAgents"
chmod 0700 "${RUNTIME_DIR}" "${RUNTIME_STATE_DIR}" "${RUNTIME_LOG_DIR}"

echo "[准备] 编译并签名 PulseRemindersSync.app (${LABEL})..."
PULSE_REMINDERS_APP_OUT="${BUILD_STAGING_APP}" \
PULSE_REMINDERS_BUNDLE_ID="${LABEL}" \
bash "${BASE_DIR}/build.sh"

# Stop any running LaunchAgent BEFORE replacing runtime files or running interactive sync.
stop_existing_agent() {
  launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
  if [[ -n "${DETECTED_LABEL}" && "${DETECTED_LABEL}" != "${LABEL}" ]]; then
    launchctl bootout "gui/${UID_NUM}/${DETECTED_LABEL}" 2>/dev/null || true
  fi
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
    if ! launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
      if [[ -n "${DETECTED_PLIST}" && "${DETECTED_PLIST}" != "${PLIST_DST}" && -f "${DETECTED_PLIST}" ]]; then
        rm -f "${DETECTED_PLIST}"
      fi
      return 0
    fi
    sleep 0.25
  done
  echo "警告：旧 LaunchAgent 在 3 秒内未完全退出，请稍后重试。" >&2
  return 1
}
stop_existing_agent

rm -rf "${RUNTIME_APP}.new"
ditto "${BUILD_STAGING_APP}" "${RUNTIME_APP}.new"
rm -rf "${RUNTIME_DIR}/.build"
codesign --verify --strict "${RUNTIME_APP}.new"
rm -rf "${RUNTIME_APP}"
mv "${RUNTIME_APP}.new" "${RUNTIME_APP}"
install -m 0700 "${BASE_DIR}/sync_engine.py" "${RUNTIME_ENGINE}"

# Pre-create launchd stdout/stderr logs with 0600 permissions.
for lf in launchd.out.log launchd.err.log runner.log sync.log; do
  if [[ -f "${RUNTIME_LOG_DIR}/${lf}" ]]; then
    chmod 0600 "${RUNTIME_LOG_DIR}/${lf}"
  else
    install -m 0600 /dev/null "${RUNTIME_LOG_DIR}/${lf}"
  fi
done

RESULT_FILE="$(mktemp "${RUNTIME_STATE_DIR}/.result.XXXXXX")"
PLIST_TMP=""
trap 'rm -f "${RESULT_FILE:-}" "${PLIST_TMP:-}"' EXIT

run_via_app() {
  rm -f "${RESULT_FILE}"
  if ! open -W -n -a "${RUNTIME_APP}" --args "$@" --result-file="${RESULT_FILE}"; then
    return 1
  fi
  if [[ ! -s "${RESULT_FILE}" ]]; then
    echo "PulseRemindersSync 未返回结果文件。" >&2
    return 1
  fi
  cat "${RESULT_FILE}"
}

check_json_ok() {
  local payload="$1"
  local label="$2"
  if ! "${PYTHON_BIN}" -c '
import json, sys
try:
    d = json.loads(sys.stdin.read())
except Exception as err:
    print(f"invalid_json: {err}", file=sys.stderr)
    raise SystemExit(1)
if not isinstance(d, dict) or d.get("ok") is not True:
    raise SystemExit(1)
' <<<"${payload}"; then
    printf '%s\n' "${payload}" >&2
    echo "${label} 返回失败状态，已中止。" >&2
    exit 1
  fi
}

echo "[1/6] 通过独立 App 责任链请求提醒事项完全访问权限（请在弹窗中点击「允许」）..."
if ! AUTH_JSON="$(run_via_app request-auth)"; then
  printf '%s\n' "${AUTH_JSON}" >&2
  echo "请求提醒事项权限失败。" >&2
  exit 1
fi
echo "${AUTH_JSON}"
check_json_ok "${AUTH_JSON}" "request-auth"
AUTH_OK="$("${PYTHON_BIN}" -c 'import json,sys; d=json.loads(sys.stdin.read()); print("1" if d.get("authorized") is True else "0")' <<<"${AUTH_JSON}")"
if [[ "${AUTH_OK}" != "1" ]]; then
  echo "未获得提醒事项权限。请前往「系统设置 -> 隐私与安全性 -> 提醒事项」开启 PulseRemindersSync 后重试。" >&2
  exit 1
fi

echo "[2/6] 定位/创建专用 iCloud 列表「Pulse待办」..."
if ! LIST_JSON="$(run_via_app ensure-list --name="Pulse待办")"; then
  printf '%s\n' "${LIST_JSON}" >&2
  echo "创建或定位「Pulse待办」列表失败。" >&2
  exit 1
fi
echo "${LIST_JSON}"
check_json_ok "${LIST_JSON}" "ensure-list"
LIST_ID="$("${PYTHON_BIN}" -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get("listId") or "")' <<<"${LIST_JSON}")"
if [[ -z "${LIST_ID}" ]]; then
  echo "创建或定位「Pulse待办」列表失败：未返回有效 listId。" >&2
  exit 1
fi

echo "[3/6] 执行只读预演 (--dry-run)..."
if ! DRY_JSON="$(run_via_app run-sync \
  --python="${PYTHON_BIN}" \
  --engine="${RUNTIME_ENGINE}" \
  --state-file="${RUNTIME_STATE_FILE}" \
  --log-file="${RUNTIME_LOG_FILE}" \
  --log-dir="${RUNTIME_LOG_DIR}" \
  --list-id="${LIST_ID}" \
  --dry-run --json)"; then
  printf '%s\n' "${DRY_JSON}" >&2
  echo "预演失败，已中止。" >&2
  exit 1
fi
echo "${DRY_JSON}"
check_json_ok "${DRY_JSON}" "dry-run"

echo "[4/6] 执行首轮双向同步 (--once)..."
if ! INIT_JSON="$(run_via_app run-sync \
  --python="${PYTHON_BIN}" \
  --engine="${RUNTIME_ENGINE}" \
  --state-file="${RUNTIME_STATE_FILE}" \
  --log-file="${RUNTIME_LOG_FILE}" \
  --log-dir="${RUNTIME_LOG_DIR}" \
  --list-id="${LIST_ID}" \
  --once --json)"; then
  printf '%s\n' "${INIT_JSON}" >&2
  echo "首轮同步失败，已中止。" >&2
  exit 1
fi
echo "${INIT_JSON}"
check_json_ok "${INIT_JSON}" "initial-sync"

echo "[5/6] 动态生成并原子安装 LaunchAgent（每 20 秒同步一次）..."
PLIST_TMP="$(mktemp "${HOME}/Library/LaunchAgents/.${LABEL}.plist.XXXXXX")"
LABEL="${LABEL}" \
RUNTIME_DIR="${RUNTIME_DIR}" \
RUNTIME_BIN="${RUNTIME_BIN}" \
RUNTIME_ENGINE="${RUNTIME_ENGINE}" \
RUNTIME_STATE_FILE="${RUNTIME_STATE_FILE}" \
RUNTIME_LOG_FILE="${RUNTIME_LOG_FILE}" \
RUNTIME_LOG_DIR="${RUNTIME_LOG_DIR}" \
PYTHON_BIN="${PYTHON_BIN}" \
LIST_ID="${LIST_ID}" \
PLIST_TMP="${PLIST_TMP}" \
"${PYTHON_BIN}" - <<'PY'
import os, plistlib
from pathlib import Path

doc = {
    "Label": os.environ["LABEL"],
    "AssociatedBundleIdentifiers": [os.environ["LABEL"]],
    "ProgramArguments": [
        os.environ["RUNTIME_BIN"],
        "run-sync",
        f"--python={os.environ['PYTHON_BIN']}",
        f"--engine={os.environ['RUNTIME_ENGINE']}",
        f"--state-file={os.environ['RUNTIME_STATE_FILE']}",
        f"--log-file={os.environ['RUNTIME_LOG_FILE']}",
        f"--log-dir={os.environ['RUNTIME_LOG_DIR']}",
        f"--list-id={os.environ['LIST_ID']}",
        "--once",
    ],
    "WorkingDirectory": os.environ["RUNTIME_DIR"],
    "EnvironmentVariables": {
        "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
        "LANG": "zh_CN.UTF-8",
        "LC_ALL": "zh_CN.UTF-8",
    },
    "LimitLoadToSessionType": "Aqua",
    "ProcessType": "Background",
    "RunAtLoad": True,
    "StartInterval": 20,
    "StandardOutPath": f"{os.environ['RUNTIME_LOG_DIR']}/launchd.out.log",
    "StandardErrorPath": f"{os.environ['RUNTIME_LOG_DIR']}/launchd.err.log",
}
tmp = Path(os.environ["PLIST_TMP"])
with tmp.open("wb") as fh:
    plistlib.dump(doc, fh)
os.chmod(tmp, 0o600)
PY
mv "${PLIST_TMP}" "${PLIST_DST}"
PLIST_TMP=""

PREV_SIG="$("${PYTHON_BIN}" - "${RUNTIME_STATE_FILE}" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
if not p.exists():
    print("0|")
else:
    try:
        st = p.stat()
        d = json.loads(p.read_text(encoding="utf-8"))
        last_sync = d.get("lastSyncAt") or ""
        print(f"{st.st_mtime_ns}|{last_sync}")
    except Exception:
        print("0|")
PY
)"

launchctl bootstrap "gui/${UID_NUM}" "${PLIST_DST}"

echo "[6/6] 等待 launchd RunAtLoad 完成首轮后台执行与 TCC 校验..."
VERIFIED="0"
for _ in $(seq 1 30); do
  sleep 0.5
  STATE_CHECK="$("${PYTHON_BIN}" - "${RUNTIME_STATE_FILE}" "${PREV_SIG}" <<'PY'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
prev = sys.argv[2]
if not p.exists():
    print("wait")
else:
    try:
        st = p.stat()
        d = json.loads(p.read_text(encoding="utf-8"))
        last_sync = d.get("lastSyncAt") or ""
        cur = f"{st.st_mtime_ns}|{last_sync}"
        auth = d.get("lastAuthStatus") or ""
        print("ok" if (cur != prev and last_sync and auth in ("fullAccess", "authorized")) else "wait")
    except Exception:
        print("wait")
PY
)"
  if [[ "${STATE_CHECK}" == "ok" ]]; then
    VERIFIED="1"
    break
  fi
done
if [[ "${VERIFIED}" != "1" ]]; then
  echo "警告：后台 launchd 验证未在 15 秒内确认完成，请检查 ${RUNTIME_LOG_DIR}/runner.log 与 ${RUNTIME_LOG_DIR}/sync.log。" >&2
  exit 1
fi

echo "已启用并通过 launchd TCC 实测：${LABEL} (gui/${UID_NUM})"
printf '卸载命令：python3 manage.py reminders disable（或 bash %q）\n' "${BASE_DIR}/scripts/disable_and_uninstall.sh"

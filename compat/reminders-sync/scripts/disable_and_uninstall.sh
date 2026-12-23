#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Apple Reminders 双向同步仅支持 macOS。" >&2
  exit 1
fi

RUNTIME_DIR="${HOME}/Library/Application Support/PulseRemindersSync"
RUNTIME_APP="${RUNTIME_DIR}/PulseRemindersSync.app"
RUNTIME_BIN="${RUNTIME_APP}/Contents/MacOS/PulseRemindersSync"
BACKUP_DIR="${RUNTIME_DIR}/state"
UID_NUM="$(id -u)"
STAMP="$(TZ=Asia/Shanghai date '+%Y%m%d-%H%M%S')"

PYTHON_BIN="/opt/homebrew/bin/python3"
if [[ ! -x "${PYTHON_BIN}" ]]; then
  PYTHON_BIN="$(command -v python3 || true)"
fi

DETECTED_LABEL=""
DETECTED_PLIST=""
if [[ -n "${PYTHON_BIN}" && -x "${PYTHON_BIN}" ]]; then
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
fi

LABEL="${PULSE_REMINDERS_BUNDLE_ID:-${DETECTED_LABEL:-com.antigravity.pulse.reminders-sync}}"
PLIST_DST="${DETECTED_PLIST:-${HOME}/Library/LaunchAgents/${LABEL}.plist}"

launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if ! launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

if [[ -f "${PLIST_DST}" ]]; then
  mkdir -p "${BACKUP_DIR}"
  chmod 0700 "${BACKUP_DIR}"
  BACKUP_PATH="${BACKUP_DIR}/${LABEL}.plist.disabled.${STAMP}"
  mv "${PLIST_DST}" "${BACKUP_PATH}"
  chmod 0600 "${BACKUP_PATH}"
  echo "已停用并将 LaunchAgent plist 移至：${BACKUP_PATH}"
else
  echo "未发现已安装的 LaunchAgent plist：${PLIST_DST}"
fi

echo "已保留 ${RUNTIME_DIR}/{state,logs}、Pulse todos.json 及 iCloud「Pulse待办」提醒数据，未做任何删除。"

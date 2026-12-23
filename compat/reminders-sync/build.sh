#!/usr/bin/env bash
set -euo pipefail

BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${PULSE_REMINDERS_APP_OUT:-${BASE_DIR}/bin/PulseRemindersSync.app}"
BUNDLE_ID="${PULSE_REMINDERS_BUNDLE_ID:-com.antigravity.pulse.reminders-sync}"
MACOS_DIR="${APP_DIR}/Contents/MacOS"
BIN_PATH="${MACOS_DIR}/PulseRemindersSync"
INFO_SRC="${BASE_DIR}/helper/Info.plist"
SWIFT_SRC="${BASE_DIR}/helper/main.swift"

ARCH="$(uname -m)"
if [[ "${ARCH}" != "arm64" && "${ARCH}" != "x86_64" ]]; then
  echo "Unsupported architecture: ${ARCH}" >&2
  exit 1
fi

rm -rf "${APP_DIR}"
mkdir -p "${MACOS_DIR}"
cp "${INFO_SRC}" "${APP_DIR}/Contents/Info.plist"
if [[ -x /usr/libexec/PlistBuddy ]]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier ${BUNDLE_ID}" "${APP_DIR}/Contents/Info.plist"
fi

swiftc -O \
  -target "${ARCH}-apple-macosx14.0" \
  -framework EventKit \
  -framework Foundation \
  -o "${BIN_PATH}" \
  "${SWIFT_SRC}"

chmod 0755 "${BIN_PATH}"
# Sign without deprecated --deep (no nested frameworks/plugins inside bundle).
codesign --force --sign - "${APP_DIR}"
codesign --verify --strict "${APP_DIR}"
echo "Built and ad-hoc signed: ${APP_DIR} (${BUNDLE_ID})"
echo "Note: ad-hoc re-signing changes CDHash; re-run scripts/authorize_and_enable.sh if TCC resets."

#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const eventName = process.argv[2] || 'Unknown';
const AUTO_UPDATE_INTERVAL_MS = 30 * 60 * 1000;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STDIN_BYTES = 512 * 1024;
const IDLE_STDIN_TIMEOUT_MS = 250;
const MAX_STDIN_TIMEOUT_MS = 1500;
const DEFAULT_INSTALLED_CLI = '~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py';
const SENSITIVE_VALUE_RE = /(?<![A-Za-z0-9_])((?:Bearer|Basic)\s+[^\s'",;]+|sk-(?:cpa-|vm-|proj-|ant-|or-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AIza[0-9A-Za-z_-]{20,}|x-antigravity-csrf-token['"]?\s*[:=]\s*(?:'[^']+'|"[^"]+"|[^\s'",;}\]]+)|(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)['"]?\s*[=:]\s*(?:'[^']+'|"[^"]+"|(?:(?:Bearer|Basic|Token)\s+)?[^\s'";&,}\]]+))/gi;

function cleanChildEnv(env = process.env) {
  const cleaned = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (/^ANTIGRAVITY_(?:CSRF_TOKEN|LS_ADDRESS|SIDECAR_)/i.test(k) || v === undefined) continue;
    cleaned[k] = v;
  }
  return cleaned;
}

function resolvePulseDir({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'AntigravityPulse');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'AntigravityPulse');
  }
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'AntigravityPulse');
}

function resolvePulseFiles(options = {}) {
  const env = options.env || process.env;
  const dir = resolvePulseDir(options);
  return {
    settingsFile: env.AG_PULSE_SETTINGS_FILE || path.join(dir, 'settings.json'),
    todosFile: env.AG_PULSE_TODOS_FILE || path.join(dir, 'todos.json'),
  };
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveStampFile() {
  const dataRoot = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    : path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'antigravity-pulse', 'panel', 'data');
  return path.join(dataRoot, 'updates', 'auto-check-stamp.json');
}

function maybeSpawnBackgroundAutoUpdate() {
  try {
    const stampFile = resolveStampFile();
    try {
      const st = fs.statSync(stampFile);
      if (Date.now() - st.mtimeMs < AUTO_UPDATE_INTERVAL_MS) return;
    } catch {}
    const updaterScript = path.join(__dirname, '..', 'compat', 'auto-updater.py');
    if (!fs.existsSync(updaterScript)) return;
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    const child = spawn(pyBin, [updaterScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: cleanChildEnv(),
    });
    child.on('error', () => {});
    if (typeof child.unref === 'function') child.unref();
  } catch {}
}

function sanitizeShortText(value, maxLen = 160) {
  if (typeof value !== 'string') return undefined;
  const firstLine = value.replace(/\r?\n[\s\S]*/, '').trim();
  if (!firstLine) return undefined;
  return firstLine.replace(SENSITIVE_VALUE_RE, '[REDACTED]').slice(0, maxLen);
}

function sanitizeToolCall(toolCall) {
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return null;
  const name = typeof toolCall.name === 'string' ? toolCall.name.slice(0, 80) : null;
  if (!name) return null;
  const rawArgs = toolCall.args || toolCall.arguments || toolCall.parameters;
  const safeArgs = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    const allowStrings = ['toolSummary', 'Path', 'path', 'Role', 'TypeName', 'Name', 'action', 'query', 'CronExpression', 'TimerCondition', 'TaskId', 'Action'];
    for (const key of allowStrings) {
      const cleaned = sanitizeShortText(rawArgs[key], 160);
      if (cleaned !== undefined) safeArgs[key] = cleaned;
    }
    if (typeof rawArgs.CommandLine === 'string') {
      const cmd = sanitizeShortText(rawArgs.CommandLine, 120);
      if (cmd !== undefined) safeArgs.CommandLine = cmd;
    }
    if (typeof rawArgs.DurationSeconds === 'number' && Number.isFinite(rawArgs.DurationSeconds)) {
      safeArgs.DurationSeconds = rawArgs.DurationSeconds;
    }
  }
  return Object.keys(safeArgs).length ? { name, args: safeArgs } : { name };
}

/**
 * Quote-aware & multiline-safe shell splitter.
 * Returns segments `{ raw, masked }` where `masked` replaces quoted string
 * bodies with `""` and strips `#` comments so pattern checks never false-fire
 * on commit messages, grep arguments, or echo strings.
 */
function extractCommandSubstitutions(text) {
  const subs = [];
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] || '';
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\' && next) {
      i++;
      continue;
    }
    if (ch === "'" && !quote) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let inner = '';
      while (j < text.length && text[j] !== '`') {
        if (text[j] === '\\' && j + 1 < text.length) {
          inner += text[j + 1];
          j += 2;
          continue;
        }
        inner += text[j];
        j++;
      }
      if (inner.trim()) subs.push(inner.trim());
      i = j;
      continue;
    }
    if (ch === '$' && next === '(') {
      let depth = 1;
      let j = i + 2;
      let subQuote = null;
      while (j < text.length && depth > 0) {
        const c = text[j];
        if (subQuote === "'") {
          if (c === "'") subQuote = null;
        } else if (c === '\\' && j + 1 < text.length) {
          j++;
        } else if (c === "'" || c === '"') {
          subQuote = subQuote === c ? null : c;
        } else if (!subQuote) {
          if (c === '(') depth++;
          else if (c === ')') depth--;
        }
        j++;
      }
      const inner = text.slice(i + 2, depth === 0 ? j - 1 : j).trim();
      if (inner) subs.push(inner);
      i = j - 1;
    }
  }
  return subs;
}

function splitShellCommands(commandLine, depth = 0) {
  if (typeof commandLine !== 'string' || !commandLine.trim() || depth > 4) return [];
  const joined = commandLine.replace(/\\\r?\n/g, ' ');
  const segments = [];
  let rawBuf = '';
  let maskBuf = '';
  let quote = null;
  let atTokenStart = true;

  const flush = () => {
    const r = rawBuf.trim();
    const m = maskBuf.trim();
    if (r) segments.push({ raw: r, masked: m });
    rawBuf = '';
    maskBuf = '';
    atTokenStart = true;
  };

  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i];
    const next = joined[i + 1] || '';

    if (quote === "'") {
      rawBuf += ch;
      if (ch === "'") {
        maskBuf += '"';
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      rawBuf += ch;
      if (ch === '\\' && next) {
        i++;
        rawBuf += joined[i];
        continue;
      }
      if (ch === '"') {
        maskBuf += '"';
        quote = null;
      }
      continue;
    }

    if (ch === '\\' && next) {
      rawBuf += ch + next;
      maskBuf += ch + next;
      i++;
      atTokenStart = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      rawBuf += ch;
      maskBuf += '"';
      atTokenStart = false;
      continue;
    }
    if (ch === '#' && atTokenStart) {
      while (i < joined.length && joined[i] !== '\n') i++;
      flush();
      continue;
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      flush();
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      i++;
      flush();
      continue;
    }
    if (ch === '|') {
      flush();
      continue;
    }

    rawBuf += ch;
    maskBuf += ch;
    atTokenStart = /\s/.test(ch);
  }
  flush();

  for (const sub of extractCommandSubstitutions(joined)) {
    segments.push(...splitShellCommands(sub, depth + 1));
  }
  return segments;
}

const ENV_ASSIGN_PREFIX_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)|(?:(?:\/\S+\/)?(?:env|command|nohup|time|nice)\s+(?:(?:-[iup]|-n\s+\S+|-u\s+\S+|-C\s+\S+)\s+)*))*/;
const COORD_DIRECT_SSH_RE = /^(?:\/\S+\/)?(?:ssh|scp|rsync)(?:\s+|$)(?!-V\b)/;
const COORD_DIRECT_GIT_PUSH_RE = /^(?:\/\S+\/)?git\s+(?:(?:-[Cc]\s+\S+|--git-dir=\S+|--work-tree=\S+|--no-pager)\s+)*push(?:\s+|$)/;
const COORD_DIRECT_GH_MUTATE_RE = /^(?:\/\S+\/)?gh\s+(?:pr\s+(?:create|edit|merge|close|ready)|release\s+(?:create|delete|edit|upload))(?:\s+|$)/;

function isCoordinatorDirectMutation(maskedSegment) {
  const stripped = maskedSegment.replace(ENV_ASSIGN_PREFIX_RE, '').trim();
  if (!stripped) return false;
  return (
    COORD_DIRECT_SSH_RE.test(stripped) ||
    COORD_DIRECT_GIT_PUSH_RE.test(stripped) ||
    COORD_DIRECT_GH_MUTATE_RE.test(stripped)
  );
}

function evaluatePreToolUse(payload, { settings = null, todos = null } = {}) {
  if (!payload || typeof payload !== 'object') return { decision: 'allow' };
  if (settings?.enabled === false) return { decision: 'allow' };
  const guardrails = settings?.guardrails;
  if (!guardrails || typeof guardrails !== 'object' || guardrails.enabled === false) {
    return { decision: 'allow' };
  }

  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || toolCall.name !== 'run_command') {
    return { decision: 'allow' };
  }
  const rawArgs = toolCall.args || toolCall.arguments || toolCall.parameters;
  const cmd = typeof rawArgs?.CommandLine === 'string' ? rawArgs.CommandLine : '';
  if (!cmd.trim()) return { decision: 'allow' };

  const segments = splitShellCommands(cmd);
  const rawConv = typeof payload.conversationId === 'string' ? payload.conversationId.trim().toLowerCase() : '';
  const convId = GUID_RE.test(rawConv) ? rawConv : null;
  const coordId = typeof todos?.coordinator?.conversationId === 'string' && GUID_RE.test(todos.coordinator.conversationId.trim())
    ? todos.coordinator.conversationId.trim().toLowerCase()
    : null;

  // 1. User-configured blocked command rules (quote-masked by default to avoid false positives in commit/grep strings)
  if (Array.isArray(guardrails.blockedCommandRules)) {
    for (const rule of guardrails.blockedCommandRules.slice(0, 25)) {
      if (!rule || typeof rule !== 'object' || typeof rule.pattern !== 'string' || !rule.pattern || rule.pattern.length > 400) {
        continue;
      }
      const flags = typeof rule.flags === 'string' && /^[gimsu]*$/.test(rule.flags) ? rule.flags.replace(/g/g, '') : 'i';
      let regex;
      try {
        regex = new RegExp(rule.pattern, flags);
      } catch {
        continue;
      }
      const matchQuoted = rule.matchQuoted === true;
      const hit = segments.some(seg => {
        const target = (matchQuoted ? seg.raw : seg.masked).replace(ENV_ASSIGN_PREFIX_RE, '').trim();
        return Boolean(target && regex.test(target));
      });
      if (hit) {
        return {
          decision: 'deny',
          reason: typeof rule.reason === 'string' && rule.reason.trim()
            ? rule.reason.trim().slice(0, 500)
            : `Blocked by Antigravity Pulse guardrail rule (${String(rule.id || 'custom').slice(0, 40)}).`,
        };
      }
    }
  }

  // 2. Opt-in Coordinator Pure-Router Guardrail
  if (guardrails.coordinatorPureRouter === true && convId && coordId && convId === coordId) {
    if (segments.some(seg => isCoordinatorDirectMutation(seg.masked))) {
      return {
        decision: 'deny',
        reason: typeof guardrails.coordinatorDenyReason === 'string' && guardrails.coordinatorDenyReason.trim()
          ? guardrails.coordinatorDenyReason.trim().slice(0, 500)
          : `当前会话已设为共享黑板总控对话（纯调度路由器），禁止直接执行 SSH / git push / PR 写操作。请用 \`python3 ${DEFAULT_INSTALLED_CLI} dispatch --new-title "<专项子对话>" ...\` 派发执行对话处理。`,
      };
    }
  }

  return { decision: 'allow' };
}

function checkEphemeralHandoffs(scratchDir, maxAgeSec = 0) {
  try {
    if (!scratchDir || !fs.existsSync(scratchDir)) return [];
    const nowMs = Date.now();
    const hits = [];
    for (const name of fs.readdirSync(scratchDir)) {
      const isHandoff = name.startsWith('handoff_') && name.endsWith('.json');
      const isTmpUpload = name.startsWith('tmp_upload_');
      if (!isHandoff && !isTmpUpload) continue;
      try {
        const st = fs.statSync(path.join(scratchDir, name));
        const ageSec = Math.max(0, (nowMs - st.mtimeMs) / 1000);
        if (ageSec >= maxAgeSec) hits.push(name);
      } catch {}
    }
    return hits;
  } catch {
    return [];
  }
}

function evaluateStop(payload, { settings = null, todos = null, scratchDir = null } = {}) {
  if (!payload || typeof payload !== 'object') return { decision: '' };
  if (settings?.enabled === false) return { decision: '' };
  // Never loop after a continuation, and never interrupt when background tasks/subagents are active.
  if (payload.continuationActive === true || payload.fullyIdle === false) return { decision: '' };
  if (payload.terminationReason !== 'NO_TOOL_CALL') return { decision: '' };

  const guardrails = settings?.guardrails && typeof settings.guardrails === 'object' ? settings.guardrails : {};
  if (guardrails.enabled === false) return { decision: '' };

  const rawConv = typeof payload.conversationId === 'string' ? payload.conversationId.trim().toLowerCase() : '';
  const convId = GUID_RE.test(rawConv) ? rawConv : null;
  const coordId = typeof todos?.coordinator?.conversationId === 'string' && GUID_RE.test(todos.coordinator.conversationId.trim())
    ? todos.coordinator.conversationId.trim().toLowerCase()
    : null;

  const effectiveScratchDir = typeof payload.artifactDirectoryPath === 'string' && payload.artifactDirectoryPath.trim()
    ? path.join(payload.artifactDirectoryPath.trim(), 'scratch')
    : scratchDir;

  // 1. Optional ephemeral handoff cleanup check (exempts coordinator with a 600s grace window for async worker pickup)
  if (guardrails.ephemeralHandoffCheck === true) {
    const isCoord = Boolean(convId && coordId && convId === coordId);
    const maxAgeSec = isCoord
      ? (Number.isFinite(guardrails.coordinatorHandoffGraceSec) ? guardrails.coordinatorHandoffGraceSec : 600)
      : (Number.isFinite(guardrails.workerHandoffMaxAgeSec) ? guardrails.workerHandoffMaxAgeSec : 0);
    const leftovers = checkEphemeralHandoffs(effectiveScratchDir, maxAgeSec);
    if (leftovers.length > 0) {
      return {
        decision: 'continue',
        reason: `[无痕收尾检查] 检测到 scratch 目录仍残留临时交接/上传文件（${leftovers.slice(0, 4).join(', ')}），请立即清理并确认销毁后再结束本轮。`,
      };
    }
  }

  // 2. Assigned Blackboard Worker Auto-Accountability (reminds at most once per dispatch if worker forgot to report)
  if (guardrails.enforceAssignedTaskReport !== false && convId && convId !== coordId && Array.isArray(todos?.items)) {
    const pendingTask = todos.items.find(item => {
      if (!item || typeof item !== 'object' || item.done === true || item.status !== 'in_progress') return false;
      const assignee = typeof item.assigneeConversationId === 'string' ? item.assigneeConversationId.trim().toLowerCase() : '';
      if (assignee !== convId) return false;
      const dispTs = typeof item.dispatchedAt === 'string' ? Date.parse(item.dispatchedAt) : NaN;
      if (!Number.isFinite(dispTs)) return false;
      const reports = Array.isArray(item.reports) ? item.reports : [];
      const reportedSinceDispatch = reports.some(r => typeof r?.at === 'string' && Date.parse(r.at) >= dispTs);
      return !reportedSinceDispatch;
    });

    if (pendingTask && typeof pendingTask.id === 'string') {
      let alreadyReminded = false;
      const remindStampFile = effectiveScratchDir ? path.join(effectiveScratchDir, '.pulse_stop_reminded.json') : null;
      if (remindStampFile) {
        const stamps = readJsonSafe(remindStampFile) || {};
        if (stamps[pendingTask.id] === pendingTask.dispatchedAt) {
          alreadyReminded = true;
        } else {
          try {
            fs.mkdirSync(path.dirname(remindStampFile), { recursive: true });
            stamps[pendingTask.id] = pendingTask.dispatchedAt;
            fs.writeFileSync(remindStampFile, JSON.stringify(stamps), { encoding: 'utf8', mode: 0o600 });
          } catch {}
        }
      }
      if (!alreadyReminded) {
        const vGate = typeof pendingTask.verifyCmd === 'string' && pendingTask.verifyCmd.trim()
          ? `（含自动验真门禁：\`${pendingTask.verifyCmd.trim().slice(0, 120)}\`）`
          : '';
        return {
          decision: 'continue',
          reason: `[Antigravity Pulse 黑板闭环提醒] 当前对话领有进行中任务 [${pendingTask.id}] ${String(pendingTask.title || '').slice(0, 80)}${vGate}，尚未向共享黑板回报结果。请完成验证并执行 \`python3 ${DEFAULT_INSTALLED_CLI} report ${pendingTask.id} --status done --message "<简短结果>" --notify-coordinator\`（如遇阻塞或待拍板请用 \`blocked\` / \`review\`）后再结束。`,
        };
      }
    }
  }

  return { decision: '' };
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    let byteCount = 0;
    let truncated = false;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(maxTimer);
      process.stdin.removeAllListeners();
      process.stdin.pause();
      resolve(val);
    };
    const finish = () => {
      if (truncated || !data) {
        done({});
        return;
      }
      try {
        done(JSON.parse(data));
      } catch {
        done({});
      }
    };
    let idleTimer = setTimeout(finish, IDLE_STDIN_TIMEOUT_MS);
    const maxTimer = setTimeout(finish, MAX_STDIN_TIMEOUT_MS);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
    if (typeof maxTimer.unref === 'function') maxTimer.unref();

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(finish, IDLE_STDIN_TIMEOUT_MS);
      if (typeof idleTimer.unref === 'function') idleTimer.unref();
      byteCount += Buffer.byteLength(chunk, 'utf8');
      if (byteCount > MAX_STDIN_BYTES) {
        truncated = true;
        return;
      }
      data += chunk;
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', () => done({}));
  });
}

async function main() {
  const payload = await readStdin();
  const rawConversationId = payload && typeof payload === 'object' ? payload.conversationId : null;
  const conversationId = typeof rawConversationId === 'string' && GUID_RE.test(rawConversationId)
    ? rawConversationId.toLowerCase()
    : null;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let scratchDir = null;

  if (conversationId) {
    let tmpFile = null;
    try {
      const brainRoot = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
      scratchDir = path.join(brainRoot, conversationId, 'scratch');
      fs.mkdirSync(scratchDir, { recursive: true });

      const stateFile = path.join(scratchDir, 'lifecycle_state.json');
      tmpFile = `${stateFile}.tmp.${process.pid}.${nowMs}`;
      const state = {
        event: eventName,
        timestamp: nowIso,
        timestampMs: nowMs,
        conversationId,
        stepIdx: typeof payload.stepIdx === 'number' ? payload.stepIdx : null,
        invocationNum: typeof payload.invocationNum === 'number' ? payload.invocationNum : null,
        fullyIdle: typeof payload.fullyIdle === 'boolean' ? payload.fullyIdle : null,
        toolCall: sanitizeToolCall(payload.toolCall),
        error: sanitizeShortText(typeof payload.error === 'string' ? payload.error : payload.error?.message, 240) || null,
        terminationReason: sanitizeShortText(payload.terminationReason, 120) || null,
        transcriptPath: typeof payload.transcriptPath === 'string' ? payload.transcriptPath.slice(0, 512) : null,
        lastUserInput: sanitizeShortText(payload.lastUserInput, 200) || null,
      };

      fs.writeFileSync(tmpFile, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, stateFile);
      tmpFile = null;
    } catch {
      if (tmpFile) {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    }
  }

  if (eventName === 'Stop' && payload && payload.fullyIdle !== false) {
    maybeSpawnBackgroundAutoUpdate();
  }

  if (eventName === 'PreToolUse') {
    const { settingsFile, todosFile } = resolvePulseFiles();
    const settings = readJsonSafe(settingsFile);
    const needTodos = Boolean(settings?.guardrails?.coordinatorPureRouter);
    const todos = needTodos ? readJsonSafe(todosFile) : null;
    process.stdout.write(JSON.stringify(evaluatePreToolUse(payload, { settings, todos })));
  } else if (eventName === 'Stop') {
    const { settingsFile, todosFile } = resolvePulseFiles();
    const settings = readJsonSafe(settingsFile);
    const todos = readJsonSafe(todosFile);
    process.stdout.write(JSON.stringify(evaluateStop(payload, { settings, todos, scratchDir })));
  } else {
    process.stdout.write(JSON.stringify({}));
  }
}

if (require.main === module) {
  main().catch(() => {
    if (eventName === 'PreToolUse') {
      process.stdout.write(JSON.stringify({ decision: 'allow' }));
    } else if (eventName === 'Stop') {
      process.stdout.write(JSON.stringify({ decision: '' }));
    } else {
      process.stdout.write(JSON.stringify({}));
    }
  });
}

module.exports = {
  GUID_RE,
  sanitizeToolCall,
  sanitizeShortText,
  cleanChildEnv,
  splitShellCommands,
  evaluatePreToolUse,
  evaluateStop,
};

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

// Release behavior checked at developers.openai.com/codex/hooks and
// developers.openai.com/codex/config-advanced on 2026-11-18 (now redirected
// to learn.chatgpt.com). No PermissionRequest maximum is documented. The
// 86400-second setting passes Codex 0.169.0-alpha.11.1 config validation;
// 600 seconds remains the documented default, not a maximum.
const PERMISSION_TIMEOUT = 86400;
const TRUST_NOTE = "Run /hooks once in Codex to review and trust Xeni's hooks.";
const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse',
  'PermissionRequest', 'Stop', 'PreModelRequest', 'PostModelRequest', 'SessionEnd', 'PostToolUse'];
const locks = new Map();
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function text(value, limit) {
  return typeof value === 'string' ? value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .slice(0, limit) : '';
}

function validateProfile(folder, profileId) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) throw new Error('Expected an absolute config folder.');
  if (typeof profileId !== 'string' || !/^codex-[a-zA-Z0-9-]+$/.test(profileId)) {
    throw new Error('Invalid Codex profile identifier.');
  }
}

function commands(relayPath, profileId, event) {
  if (typeof relayPath !== 'string' || !(path.isAbsolute(relayPath) || path.win32.isAbsolute(relayPath)) ||
      /["\r\n\x00$`%!]/.test(relayPath)) throw new Error('Unsafe or non-absolute relay path.');
  const command = `"${relayPath}" codex ${profileId} ${event}`;
  // Codex uses the session shell. A quoted executable alone is not callable
  // in PowerShell. cmd's call form works from both PowerShell and cmd while
  // keeping command as the quoted relay ownership marker. Paths containing
  // expansion syntax are rejected above because call performs expansion again.
  return { command, commandWindows: `cmd.exe /d /c call ${command}` };
}

function handlers(relayPath, profileId, event) {
  return { type: 'command', ...commands(relayPath, profileId, event),
    timeout: event === 'PermissionRequest' ? PERMISSION_TIMEOUT : 1,
    ...(event === 'PostToolUse' ? { async: true } : {}) };
}

function owned(handler, profileId) {
  if (!object(handler) || handler.type !== 'command' || typeof handler.command !== 'string') return false;
  const match = /^"[^"\r\n]+" codex ([a-zA-Z0-9-]+) ([a-zA-Z]+)$/.exec(handler.command);
  return !!match && match[1] === profileId;
}

function decode(bytes) {
  const config = JSON.parse(bytes.toString('utf8'));
  if (!object(config) || (Object.hasOwn(config, 'hooks') && !object(config.hooks))) {
    throw new Error('hooks.json must contain an object with an optional hooks object.');
  }
  for (const groups of Object.values(config.hooks || {})) {
    if (!Array.isArray(groups) || groups.some(group => !object(group) ||
        !Array.isArray(group.hooks) || group.hooks.some(handler => !object(handler)))) {
      throw new Error('Invalid hook matcher groups in hooks.json.');
    }
  }
  return config;
}

async function readConfig(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('hooks.json must be a regular file.');
    const bytes = await fs.readFile(file);
    return { bytes, config: decode(bytes), mode: stat.mode };
  } catch (error) {
    if (error.code === 'ENOENT') return { bytes: null, config: {}, mode: 0o600 };
    throw error;
  }
}

function removeOwned(config, profileId) {
  let changed = false;
  for (const [event, groups] of Object.entries(config.hooks || {})) {
    const kept = [];
    for (const group of groups) {
      const rest = group.hooks.filter(handler => !owned(handler, profileId));
      if (rest.length === group.hooks.length) kept.push(group);
      else {
        changed = true;
        if (rest.length) kept.push({ ...group, hooks: rest });
      }
    }
    if (kept.length) config.hooks[event] = kept;
    else if (groups.length) delete config.hooks[event];
  }
  return changed;
}

async function backups(file) {
  const prefix = `${path.basename(file)}.xeni-backup-`;
  return (await fs.readdir(path.dirname(file), { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.startsWith(prefix) &&
      /^\d{8}-\d{6}$/.test(entry.name.slice(prefix.length)))
    .map(entry => path.join(path.dirname(file), entry.name)).sort().reverse();
}

async function backup(file, bytes) {
  if (bytes === null) return;
  // Reserve a distinct timestamp even when changes occur in the same second.
  let date = Date.now();
  const latest = (await backups(file))[0];
  if (latest) {
    const stamp = latest.slice(-15);
    const previous = Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1,
      +stamp.slice(6, 8), +stamp.slice(9, 11), +stamp.slice(11, 13), +stamp.slice(13, 15));
    if (Number.isFinite(previous)) date = Math.max(date, previous + 1000);
  }
  for (;;) {
    const stamp = new Date(date).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    try {
      await fs.writeFile(`${file}.xeni-backup-${stamp}`, bytes, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      date += 1000;
    }
  }
  // Keep the first pristine backup permanently, plus the two most recent backups.
  for (const old of (await backups(file)).slice(2, -1)) await fs.unlink(old);
}

async function write(file, original, bytes) {
  if (original.bytes && original.bytes.equals(bytes)) return;
  // Refuse a concurrently changed file instead of overwriting another writer.
  const current = await readConfig(file);
  if (!(original.bytes === null ? current.bytes === null : current.bytes?.equals(original.bytes))) {
    throw new Error('hooks.json changed while Xeni was editing it; retry.');
  }
  await backup(file, original.bytes);
  const temporary = `${file}.xeni-${crypto.randomBytes(8).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx', mode: original.mode });
    const latest = await readConfig(file);
    if (!(original.bytes === null ? latest.bytes === null : latest.bytes?.equals(original.bytes))) {
      throw new Error('hooks.json changed while Xeni was editing it; retry.');
    }
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

function serialized(folder, operation) {
  const key = path.resolve(folder).toLowerCase();
  const next = (locks.get(key) || Promise.resolve()).catch(() => {}).then(operation);
  locks.set(key, next);
  return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
}

async function looksLikeConfig(folder) {
  if (typeof folder !== 'string' || !folder || !(await fs.stat(folder).catch(() => null))?.isDirectory()) return false;
  for (const marker of ['config.toml', 'hooks.json', 'sessions', 'history.jsonl']) {
    if (await fs.access(path.join(folder, marker)).then(() => true, () => false)) return true;
  }
  return false;
}

async function scan() {
  const home = os.homedir();
  const folders = [path.join(home, '.codex')];
  const entries = await fs.readdir(home, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('.codex') && entry.name !== '.codex') {
      folders.push(path.join(home, entry.name));
    }
  }
  if (process.env.CODEX_HOME) folders.push(path.resolve(process.env.CODEX_HOME));
  const found = [];
  const seen = new Set();
  for (const folder of folders) {
    const key = path.resolve(folder).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!(await looksLikeConfig(folder))) continue;
    const name = path.basename(folder);
    const suffix = name.replace(/^\.codex[-_. ]*/, '');
    found.push({ agent: 'codex', folder,
      suggestedName: key === path.join(home, '.codex').toLowerCase() ? 'Codex (default)' : `Codex (${text(suffix || name, 80)})`,
      // The hub owns the saved profile list and fills in alreadyAdded.
      alreadyAdded: false });
  }
  return found;
}

async function connect({ folder, profileId, relayPath }) {
  try {
    validateProfile(folder, profileId);
    return await serialized(folder, async () => {
      if (!(await fs.stat(folder)).isDirectory()) throw new Error('Config folder is not a directory.');
      const notes = [TRUST_NOTE,
        `Permission hooks wait up to ${PERMISSION_TIMEOUT} seconds (24 hours; no maximum is documented).`];
      let toml = '';
      try { toml = await fs.readFile(path.join(folder, 'config.toml'), 'utf8'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (toml.includes('[[hooks.') || toml.includes('[hooks')) {
        notes.push('Codex merges hooks.json and inline config.toml hooks and may warn at startup.');
      }
      const file = path.join(folder, 'hooks.json');
      const original = await readConfig(file);
      const config = structuredClone(original.config);
      removeOwned(config, profileId);
      if (!config.hooks) config.hooks = {};
      for (const event of EVENTS) {
        if (!Object.hasOwn(config.hooks, event)) config.hooks[event] = [];
        config.hooks[event].push({ hooks: [handlers(relayPath, profileId, event)] });
      }
      if (!isDeepStrictEqual(config, original.config)) {
        await write(file, original, Buffer.from(`${JSON.stringify(config, null, 2)}\n`));
      }
      return { ok: true, notes };
    });
  } catch (error) { return { ok: false, error: text(error.message, 600) }; }
}

function comparable(config) {
  const copy = structuredClone(config);
  for (const [event, groups] of Object.entries(copy.hooks || {})) {
    if (groups.length === 0) delete copy.hooks[event];
  }
  if (object(copy.hooks) && Object.keys(copy.hooks).length === 0) delete copy.hooks;
  return copy;
}

async function disconnect({ folder, profileId }) {
  try {
    validateProfile(folder, profileId);
    return await serialized(folder, async () => {
      const file = path.join(folder, 'hooks.json');
      const original = await readConfig(file);
      const config = structuredClone(original.config);
      if (!removeOwned(config, profileId)) return { ok: true };
      let bytes = Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
      // Restore original formatting only if it would preserve every current
      // unrelated setting. Never restore a backup over subsequent user edits.
      for (const saved of await backups(file)) {
        try {
          const savedBytes = await fs.readFile(saved);
          const savedConfig = decode(savedBytes);
          if (isDeepStrictEqual(comparable(config), comparable(savedConfig))) {
            bytes = savedBytes;
            break;
          }
        } catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
      }
      await write(file, original, bytes);
      return { ok: true };
    });
  } catch (error) { return { ok: false, error: text(error.message, 600) }; }
}

async function isConnected({ folder, profileId, relayPath }) {
  try {
    validateProfile(folder, profileId);
    const { config } = await readConfig(path.join(folder, 'hooks.json'));
    return EVENTS.every(event => (config.hooks?.[event] || []).some(group =>
      !group.matcher && group.hooks.some(handler => isDeepStrictEqual(handler, handlers(relayPath, profileId, event)))));
  } catch { return false; }
}

function summaryFor(tool, input) {
  let file = input.file_path || input.path || input.filename;
  if (!file && tool === 'apply_patch' && typeof input.command === 'string') {
    file = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/m.exec(input.command)?.[1];
  }
  const suffix = typeof file === 'string' ? path.win32.basename(file.replace(/\//g, '\\')) : text(input.command, 40);
  return text([tool, suffix].filter(Boolean).join(' '), 80);
}

function parseHook(hookName, payload) {
  if (!object(payload) || !EVENTS.includes(hookName) ||
      (payload.hook_event_name !== undefined && payload.hook_event_name !== hookName)) return null;
  const sessionId = text(payload.session_id, 256);
  if (!sessionId || typeof payload.cwd !== 'string') return null;
  const parsed = { sessionId, cwd: text(payload.cwd, 4096), signal: 'ignore' };
  const toolUseId = text(payload.tool_use_id, 200);
  if (toolUseId) parsed.toolUseId = toolUseId;
  // Codex documents agent_id as the subagent identifier, available on model hooks.
  if (typeof payload.agent_id === 'string' && payload.agent_id.trim()) parsed.subagent = true;
  // Subagent hooks use the parent session_id. PermissionRequest has no
  // documented per-request id; each relay HTTP invocation is a separate request.
  // Keep no mutable request slot here: approvals can overlap other hook calls.
  switch (hookName) {
    case 'SessionStart': parsed.signal = 'session-start'; break;
    case 'UserPromptSubmit':
    case 'PreModelRequest': parsed.signal = 'working'; break;
    case 'PostToolUse':
      parsed.signal = 'tool-done';
      parsed.tool = text(payload.tool_name, 80) || 'Tool';
      break;
    case 'PreToolUse':
    case 'PermissionRequest': {
      const tool = text(payload.tool_name, 80) || 'Tool';
      const input = object(payload.tool_input) ? payload.tool_input : {};
      Object.assign(parsed, { tool, summary: summaryFor(tool, input),
        signal: hookName === 'PreToolUse' ? 'tool' : 'attention-permission' });
      if (hookName === 'PermissionRequest') {
        parsed.request = { tool, summary: parsed.summary, answerable: true };
        const detail = text(input.command, Infinity) || text(input.description, Infinity);
        if (detail) parsed.request.detail = detail.slice(0, 600);
        if (detail.length > 600) parsed.request.truncated = true;
      }
      break;
    }
    case 'Stop': parsed.signal = 'done'; break;
    case 'SessionEnd': parsed.signal = 'session-end'; break;
    case 'PostModelRequest':
      // This is an attempt failure, not proof the turn permanently failed.
      // The next PreModelRequest reports working when Codex retries.
      if (payload.status === 'failed') {
        parsed.signal = 'attention-error';
        parsed.summary = text(payload.error, 80) || 'Model request failed';
      }
      break;
  }
  return parsed;
}

function buildPermissionResponse(parsed, decision) {
  if (parsed?.signal !== 'attention-permission' || parsed.request?.answerable !== true ||
      (decision !== 'allow' && decision !== 'deny')) return { stdout: '', exitCode: 0 };
  const response = { behavior: decision };
  if (decision === 'deny') response.message = 'Denied by the user in Xeni.';
  return { stdout: JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PermissionRequest', decision: response
  } }), exitCode: 0 };
}

module.exports = { agent: 'codex', scan, looksLikeConfig, TRUST_NOTE, connect, disconnect, isConnected, parseHook, buildPermissionResponse };

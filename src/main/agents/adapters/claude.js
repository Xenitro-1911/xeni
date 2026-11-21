// Claude Code adapter: installs Xeni's hooks into <config folder>/settings.json, turns hook
// payloads into the hub's signals, and builds permission answers.
//
// Checked against the Claude Code hooks reference (code.claude.com/docs/en/hooks):
//   - A hook handler is { type: 'command', command, args, timeout (seconds), async, onFailure }.
//     With "args" set the command runs directly, with no shell ("exec form"), so a path with
//     spaces needs no quoting and no shell (Git Bash or PowerShell) is involved. Xeni uses this
//     form: command = the relay path, args = [agent, profileId, hookName]. (The contract's quoted
//     command string would be printed, not run, by PowerShell on a machine without Git Bash.)
//   - Every handler gets onFailure: 'continue', so a relay that was moved or deleted can never
//     block a tool.
//   - Only PermissionRequest blocks (it holds until the user answers in Xeni). Its timeout is
//     86400 seconds (a day; the docs state no maximum, the documented default is 600).
//   - The other hooks run with async: true (they cannot block or decide anything).
//   - Permission answer: { hookSpecificOutput: { hookEventName: 'PermissionRequest',
//     decision: { behavior: 'allow' | 'deny', message?, interrupt? } } }, exit code 0.
//   - Notification types: permission_prompt (about 6 s after a prompt appears), idle_prompt
//     (about 60 s after the turn ended), elicitation_dialog, and others (ignored here).
//   - StopFailure replaces Stop when a turn ends on an API error (rate limit, billing, ...).
//   - AskUserQuestion: its tool_input has questions[{question, header, options[{label,
//     description}], multiSelect}]; the docs say a hook supplies the answer through
//     updatedInput.answers = { "<question text>": "<label>" }. That is documented for
//     PreToolUse, and the PermissionRequest page says AskUserQuestion "needs" updatedInput, but
//     it was not proven end to end that AskUserQuestion reaches PermissionRequest and that the
//     answer is accepted, so answering stays off (ANSWER_PROVEN) and a question is shown read-only.
//
// Never reads or writes credential files. Never writes trust state for hooks.

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { readJson, writeJson } = require('../config-file');
const { oneLine, multiLine, baseName } = require('../text');

const agent = 'claude';
const PERMISSION_TIMEOUT_SECONDS = 86400; // one day: the user may be away; the docs state no maximum (see the real-run check in the report)
const STATUS_TIMEOUT_SECONDS = 5;
const ANSWER_PROVEN = false; // see the note above: flip only after it is proven end to end

// event, matcher (only where it narrows the hook), async
const HOOKS = [
  { event: 'SessionStart', async: true },
  { event: 'UserPromptSubmit', async: true },
  { event: 'PreToolUse', async: true },
  { event: 'PostToolUse', async: true },
  { event: 'PostToolUseFailure', async: true },
  { event: 'PermissionRequest', async: false },
  { event: 'Notification', async: true },
  { event: 'Stop', async: true },
  { event: 'StopFailure', async: true },
  { event: 'SessionEnd', async: true },
];

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

// --- Hook files -----------------------------------------------------------------------------

function settingsFile(folder) {
  return path.join(folder, 'settings.json');
}

const norm = (p) => (typeof p === 'string' ? path.normalize(p).toLowerCase() : '');

// The relay a handler runs, whether written as exec form (command = the path) or as a quoted
// command string, or null. Only used to recognise entries that are Xeni's.
function relayOf(handler) {
  if (!handler || typeof handler.command !== 'string') return null;
  let command = handler.command.trim();
  if (command.startsWith('"')) {
    const end = command.indexOf('"', 1);
    command = end > 0 ? command.slice(1, end) : command.slice(1);
  } else if (!/xenirelay\.exe$/i.test(command)) {
    const at = command.toLowerCase().indexOf('xenirelay.exe');
    command = at >= 0 ? command.slice(0, at + 'xenirelay.exe'.length) : command;
  }
  return /(^|[\\/])xenirelay\.exe$/i.test(command) ? command : null;
}

function handlerFor(spec, { profileId, relayPath }) {
  const handler = {
    type: 'command',
    command: relayPath,
    args: [agent, profileId, spec.event],
    timeout: spec.event === 'PermissionRequest' ? PERMISSION_TIMEOUT_SECONDS : STATUS_TIMEOUT_SECONDS,
    onFailure: 'continue',
  };
  if (spec.async) handler.async = true;
  return handler;
}

// The hooks object without any of Xeni's handlers (empty groups they leave behind are dropped).
function withoutXeni(hooks) {
  const result = {};
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) {
      result[event] = groups;
      continue;
    }
    const kept = [];
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const rest = group.hooks.filter((h) => relayOf(h) === null);
      if (rest.length === group.hooks.length) kept.push(group);
      else if (rest.length) kept.push({ ...group, hooks: rest });
    }
    if (kept.length) result[event] = kept;
  }
  return result;
}

function writeError(err) {
  return err && err.code === 'XENI_CHANGED'
    ? 'settings.json changed while Xeni was editing it (is Claude Code writing it?). Nothing was changed; try again.'
    : `could not write settings.json: ${(err && err.code) || 'error'}`;
}

async function connect({ folder, profileId, relayPath }) {
  if (!folder || !profileId || !relayPath) return { ok: false, error: 'missing folder, profile or relay' };
  try {
    const stat = await fs.stat(folder);
    if (!stat.isDirectory()) return { ok: false, error: 'not a folder' };
  } catch {
    return { ok: false, error: 'folder not found' };
  }
  const file = settingsFile(folder);
  const read = await readJson(file);
  if (read.error) return { ok: false, error: read.error };
  const data = read.data;
  if (data.hooks !== undefined && (!data.hooks || typeof data.hooks !== 'object' || Array.isArray(data.hooks))) {
    return { ok: false, error: 'settings.json has a "hooks" entry that is not an object; fix it first' };
  }
  const hooks = withoutXeni(data.hooks || {});
  for (const spec of HOOKS) {
    const group = { hooks: [handlerFor(spec, { profileId, relayPath })] };
    if (spec.matcher) group.matcher = spec.matcher;
    hooks[spec.event] = [...(Array.isArray(hooks[spec.event]) ? hooks[spec.event] : []), group];
  }
  try {
    await writeJson(file, { ...data, hooks }, read.exists ? read.text : undefined);
  } catch (err) {
    return { ok: false, error: writeError(err) };
  }
  return {
    ok: true,
    notes: ['Hooks added to settings.json. Claude Code sessions that are already open may need a restart to pick them up.'],
  };
}

async function disconnect({ folder }) {
  const file = settingsFile(folder);
  const read = await readJson(file);
  if (read.error) return { ok: false, error: read.error };
  if (!read.exists || !read.data.hooks || typeof read.data.hooks !== 'object') return { ok: true };
  const hooks = withoutXeni(read.data.hooks);
  const data = { ...read.data };
  if (Object.keys(hooks).length) data.hooks = hooks;
  else delete data.hooks;
  try {
    await writeJson(file, data, read.text);
  } catch (err) {
    return { ok: false, error: writeError(err) };
  }
  return { ok: true };
}

async function isConnected({ folder, profileId, relayPath }) {
  const read = await readJson(settingsFile(folder));
  if (read.error || !read.exists || !read.data.hooks || typeof read.data.hooks !== 'object') return false;
  return HOOKS.every((spec) => {
    const want = handlerFor(spec, { profileId, relayPath });
    const groups = read.data.hooks[spec.event];
    return Array.isArray(groups) && groups.some((group) => group && Array.isArray(group.hooks) &&
      (group.matcher || undefined) === (spec.matcher || undefined) &&
      group.hooks.some((h) => h && norm(h.command) === norm(want.command) && isDeepStrictEqual(h.args, want.args) &&
        h.timeout === want.timeout && Boolean(h.async) === Boolean(want.async) && h.onFailure === 'continue'));
  });
}

// --- Finding folders ------------------------------------------------------------------------

async function isDir(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(p) {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function looksLikeConfig(folder) {
  for (const name of ['settings.json', 'projects', 'sessions', 'history.jsonl', 'history']) {
    if (await exists(path.join(folder, name))) return true;
  }
  return false;
}

function suggestedName(folder, isDefault) {
  if (isDefault) return 'Claude (default)';
  const base = path.basename(folder);
  const suffix = base.toLowerCase().startsWith('.claude') ? base.slice('.claude'.length) : null;
  if (suffix === null) return oneLine(`Claude (${base})`, 40);
  const words = suffix.replace(/^[-_.\s]+/, '').replace(/[-_.]+/g, ' ').trim();
  return oneLine(words ? `Claude ${words}` : 'Claude', 40);
}

// Folders only; no file inside is read.
async function scan() {
  const home = os.homedir();
  const candidates = [];
  const defaultFolder = path.join(home, '.claude');
  candidates.push({ folder: defaultFolder, isDefault: true });
  try {
    for (const entry of await fs.readdir(home, { withFileTypes: true })) {
      if (entry.isDirectory() && /^\.claude/i.test(entry.name)) candidates.push({ folder: path.join(home, entry.name) });
    }
  } catch {
    // Home not listable: the other candidates still count.
  }
  const custom = process.env.CLAUDE_CONFIG_DIR;
  if (custom && path.isAbsolute(custom)) candidates.push({ folder: custom });

  const seen = new Set();
  const found = [];
  for (const candidate of candidates) {
    const key = norm(candidate.folder);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!(await isDir(candidate.folder)) || !(await looksLikeConfig(candidate.folder))) continue;
    found.push({
      agent,
      folder: candidate.folder,
      suggestedName: suggestedName(candidate.folder, candidate.isDefault || key === norm(defaultFolder)),
      alreadyAdded: false,
    });
  }
  return found;
}

// --- Reading hooks --------------------------------------------------------------------------

function idOf(payload) {
  const id = payload && payload.session_id;
  return typeof id === 'string' && /^[\w.:-]{1,100}$/.test(id) ? id : null;
}

// The tool and a short description for status lines: tool name + a file name, or the start of a
// command (40 characters). Never a full path.
function toolSummary(name, input) {
  const tool = oneLine(typeof name === 'string' ? name : '', 40) || 'Tool';
  const i = input && typeof input === 'object' ? input : {};
  if (tool === 'Bash' && typeof i.command === 'string') return oneLine(`${tool}: ${oneLine(i.command, 40)}`, 80);
  if (FILE_TOOLS.has(tool)) {
    const file = baseName(i.file_path || i.notebook_path || i.path);
    if (file) return oneLine(`${tool} ${file}`, 80);
  }
  return tool;
}

const DETAIL_MAX = 600;

// What the user is asked to approve, in full as far as it fits: summary is one short line, detail is
// the whole command, the whole path, the URL, the start of the plan, or the tool's input;
// truncated is true when detail had to be cut.
function permissionRequest(name, input) {
  const tool = oneLine(typeof name === 'string' ? name : '', 60) || 'Tool';
  const i = input && typeof input === 'object' ? input : {};
  let summary = tool;
  let full = '';
  if (typeof i.command === 'string') {
    summary = oneLine(i.command, 80);
    full = i.command;
  } else {
    const filePath = i.file_path || i.notebook_path || i.path;
    const file = baseName(filePath);
    if (file) {
      summary = oneLine(`${tool} ${file}`, 80);
      full = String(filePath);
    } else if (typeof i.url === 'string') {
      summary = oneLine(`${tool} ${i.url}`, 80);
      full = i.url;
    } else if (typeof i.pattern === 'string') {
      summary = oneLine(`${tool} ${i.pattern}`, 80);
      full = i.pattern;
    } else if (tool === 'ExitPlanMode' && typeof i.plan === 'string') {
      summary = 'Approve the plan';
      full = i.plan;
    } else if (Object.keys(i).length) {
      try { full = JSON.stringify(i); } catch { full = ''; }
    }
  }
  const request = { tool, summary: summary || tool, answerable: true };
  const detail = multiLine(full, DETAIL_MAX);
  if (detail) {
    request.detail = detail;
    if (Array.from(full).length > DETAIL_MAX) request.truncated = true;
  }
  return request;
}

// AskUserQuestion: the first question and, when there is exactly one single-choice question,
// its options. Answering is only offered if ANSWER_PROVEN.
function questionRequest(input, held) {
  const questions = input && Array.isArray(input.questions) ? input.questions.filter((q) => q && typeof q === 'object') : [];
  if (!questions.length) return null;
  const first = questions[0];
  const labels = Array.isArray(first.options)
    ? first.options.map((o) => oneLine(o && typeof o === 'object' ? o.label : o, 80)).filter(Boolean).slice(0, 8) : [];
  const request = {
    tool: 'AskUserQuestion',
    summary: oneLine(first.question, 160) || 'Claude asks a question',
    answerable: Boolean(held && ANSWER_PROVEN && questions.length === 1 && first.multiSelect !== true && labels.length),
  };
  if (labels.length) request.options = labels;
  if (questions.length > 1) request.detail = multiLine(questions.map((q) => oneLine(q.question, 150)).join('\n'), 600);
  return request;
}

const ERROR_TEXT = {
  rate_limit: 'Rate limit reached',
  authentication_failed: 'Sign-in failed',
  oauth_org_not_allowed: 'Organisation not allowed',
  account_on_hold: 'Account on hold',
  billing_error: 'Billing problem',
  invalid_request: 'Invalid request',
  model_not_found: 'Model not found',
  server_error: 'Claude is overloaded or down',
  max_output_tokens: 'Output limit reached',
  cloud_credential_error: 'Cloud credentials problem',
};

// null (not for Xeni) or { sessionId, cwd, signal, tool?, summary?, request?, toolInput? }.
function parseHook(hookName, payload) {
  if (!payload || typeof payload !== 'object') return null;
  const sessionId = idOf(payload);
  if (!sessionId) return null;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd.slice(0, 1000) : '';
  const base = { sessionId, cwd };
  const input = payload.tool_input;
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';

  switch (hookName) {
    case 'SessionStart':
      return { ...base, signal: 'session-start' };
    case 'UserPromptSubmit':
      return { ...base, signal: 'working' };
    case 'PreToolUse': {
      if (toolName === 'AskUserQuestion') {
        const request = questionRequest(input, false);
        return { ...base, signal: 'attention-question', tool: 'AskUserQuestion', summary: request ? request.summary : 'Question', ...(request ? { request } : {}) };
      }
      return { ...base, signal: 'tool', tool: oneLine(toolName, 40) || 'Tool', summary: toolSummary(toolName, input) };
    }
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // The call finished: the question is answered, and a request held for this call is over.
      return toolName === 'AskUserQuestion' ? { ...base, signal: 'clear-attention' } : { ...base, signal: 'tool-done', tool: oneLine(toolName, 40) || 'Tool' };
    case 'PermissionRequest': {
      if (toolName === 'AskUserQuestion') {
        const request = questionRequest(input, true);
        if (!request) return { ...base, signal: 'attention-question', tool: 'AskUserQuestion', summary: 'Question' };
        return { ...base, signal: 'attention-question', tool: request.tool, summary: request.summary, request, toolInput: input };
      }
      const request = permissionRequest(toolName, input);
      return { ...base, signal: 'attention-permission', tool: request.tool, summary: request.summary, request };
    }
    case 'Notification': {
      const type = payload.notification_type;
      if (type === 'permission_prompt') return { ...base, signal: 'attention-permission' };
      if (type === 'idle_prompt') return { ...base, signal: 'done' };
      if (type === 'elicitation_dialog' || type === 'elicitation_url_dialog') {
        const message = oneLine(payload.message, 160) || 'A question needs your answer';
        return { ...base, signal: 'attention-question', tool: 'Question', summary: message, request: { tool: 'Question', summary: message, answerable: false } };
      }
      if (type === 'elicitation_complete' || type === 'elicitation_response') return { ...base, signal: 'clear-attention' };
      return { ...base, signal: 'ignore' };
    }
    case 'Stop':
      return { ...base, signal: 'done' };
    case 'StopFailure': {
      const kind = typeof payload.error === 'string' ? payload.error : 'unknown';
      return { ...base, signal: 'attention-error', summary: ERROR_TEXT[kind] || 'The turn ended with an error' };
    }
    case 'SessionEnd':
      return { ...base, signal: 'session-end' };
    default:
      return { ...base, signal: 'ignore' };
  }
}

// --- Answers --------------------------------------------------------------------------------

function buildPermissionResponse(parsed, decision) {
  const body = decision === 'allow'
    ? { behavior: 'allow' }
    : { behavior: 'deny', message: 'Denied from Xeni', interrupt: false };
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: body } }), exitCode: 0 };
}

// An answer to a held AskUserQuestion: allow, with the chosen label in updatedInput.answers.
// null if the request cannot be answered this way.
function buildAnswerResponse(parsed, option) {
  const input = parsed && parsed.toolInput;
  const questions = input && Array.isArray(input.questions) ? input.questions : [];
  if (!ANSWER_PROVEN || questions.length !== 1 || questions[0].multiSelect === true) return null;
  const labels = (questions[0].options || []).map((o) => (o && typeof o === 'object' ? o.label : o));
  if (!labels.includes(option) || typeof questions[0].question !== 'string') return null;
  const updatedInput = { ...input, answers: { [questions[0].question]: option } };
  return {
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput } } }),
    exitCode: 0,
  };
}

module.exports = { agent, scan, connect, disconnect, isConnected, parseHook, buildPermissionResponse, buildAnswerResponse, looksLikeConfig };

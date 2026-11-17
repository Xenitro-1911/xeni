// Self test for the Agent Hub, the Claude adapter and the relay (development only, not packaged).
//   node tools/agent-hub-selftest.js
// Runs the real hub (src/main/agents/hub.js, no Electron) on a random loopback port with temporary
// folders only. It never touches a real Claude Code folder or %APPDATA%\Xeni: the relay is started
// with APPDATA pointing at a temporary folder. Needs tools/agent-relay/XeniRelay.exe (npm run build:relay).

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHub, profileIdFor, computeOverall } = require('../src/main/agents/hub');
const claude = require('../src/main/agents/adapters/claude');

const root = path.resolve(__dirname, '..');
const relayExe = path.join(root, 'tools', 'agent-relay', 'XeniRelay.exe');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'xeni-hub-test-'));
const appData = path.join(temp, 'appdata');
const xeniDir = path.join(appData, 'Xeni');
const hubFile = path.join(xeniDir, 'agent-hub.json');
// A relay path with spaces, like C:\Program Files\Xeni\resources\agent\XeniRelay.exe.
const spacedDir = path.join(temp, 'Program Files', 'Xeni test');
fs.mkdirSync(spacedDir, { recursive: true });
const relayCopy = path.join(spacedDir, 'XeniRelay.exe');
fs.copyFileSync(relayExe, relayCopy);

let failures = 0;
const check = (ok, label, detail = '') => {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${!ok && detail ? ` (${detail})` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(15); }
  return fn();
}

function request(port, token, body, { raw, headers } = {}) {
  return new Promise((resolve, reject) => {
    const data = raw !== undefined ? raw : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/hook', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...(token ? { 'X-Xeni-Token': token } : {}), ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function runRelay(args, input, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(relayCopy, args, { env: { ...process.env, APPDATA: appData, ...env }, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const started = Date.now();
    child.on('close', (code) => resolve({ code, out, err, ms: Date.now() - started, child }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    runRelay.last = child;
  });
}

(async () => {
  // --- Overall (the four cases plus none) ---
  const o = (...states) => computeOverall(states.map((state) => ({ state })));
  check(o() === 'none', 'overall: no sessions = none');
  check(o('working', 'working') === 'working', 'overall: all working = working');
  check(o('working', 'done') === 'mixed', 'overall: working + done = mixed');
  check(o('done', 'done') === 'done', 'overall: all done = done');
  check(o('working', 'done', 'attention') === 'attention', 'overall: any attention wins');

  // --- Claude adapter on temporary folders ---
  const folder = path.join(temp, 'claude-config');
  fs.mkdirSync(folder);
  const other = { type: 'command', command: 'echo mine' };
  fs.writeFileSync(path.join(folder, 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [{ hooks: [other] }], Custom: [{ hooks: [other] }] } }, null, 2));
  const profileId = profileIdFor('claude', folder);
  check(/^claude-[0-9a-f]{8}$/.test(profileId) && profileId === profileIdFor('claude', folder.toUpperCase()), 'profileId: claude-<8 hex> from the lower-cased path');
  check(await claude.isConnected({ folder, profileId, relayPath: relayCopy }) === false, 'adapter: not connected before connect');
  let r = await claude.connect({ folder, profileId, relayPath: relayCopy });
  check(r.ok, 'adapter: connect ok', r.error);
  let settings = JSON.parse(fs.readFileSync(path.join(folder, 'settings.json'), 'utf8'));
  check(settings.model === 'x' && settings.hooks.Custom.length === 1 && settings.hooks.Stop[0].hooks[0].command === 'echo mine', 'adapter: existing settings and unrelated hooks preserved');
  check(settings.hooks.Stop.length === 2 && settings.hooks.PermissionRequest[0].hooks[0].timeout === 86400 && !settings.hooks.PermissionRequest[0].hooks[0].async, 'adapter: PermissionRequest blocks with timeout 86400');
  check(settings.hooks.PreToolUse[0].hooks[0].async === true && settings.hooks.PreToolUse[0].hooks[0].onFailure === 'continue', 'adapter: status hooks async with onFailure continue');
  check(settings.hooks.PostToolUse[0].matcher === 'AskUserQuestion', 'adapter: PostToolUse only for AskUserQuestion');
  check(settings.hooks.SessionStart[0].hooks[0].command === relayCopy && JSON.stringify(settings.hooks.SessionStart[0].hooks[0].args) === JSON.stringify(['claude', profileId, 'SessionStart']), 'adapter: exec form, path with spaces not quoted');
  check(fs.readdirSync(folder).some((n) => n.startsWith('settings.json.xeni-backup-')), 'adapter: backup written before first change');
  check(await claude.isConnected({ folder, profileId, relayPath: relayCopy }) === true, 'adapter: connected after connect');
  check(await claude.isConnected({ folder, profileId, relayPath: relayExe }) === false, 'adapter: other relay path is not connected');
  r = await claude.connect({ folder, profileId, relayPath: relayExe });
  settings = JSON.parse(fs.readFileSync(path.join(folder, 'settings.json'), 'utf8'));
  check(r.ok && settings.hooks.Stop.length === 2 && settings.hooks.SessionStart.length === 1 && await claude.isConnected({ folder, profileId, relayPath: relayExe }), 'adapter: reconnect with a new relay path replaces only Xeni entries');
  for (let i = 0; i < 5; i++) { await claude.connect({ folder, profileId, relayPath: i % 2 ? relayCopy : relayExe }); await sleep(1100); }
  check(fs.readdirSync(folder).filter((n) => n.startsWith('settings.json.xeni-backup-')).length <= 3, 'adapter: at most 3 backups');
  r = await claude.disconnect({ folder, profileId });
  settings = JSON.parse(fs.readFileSync(path.join(folder, 'settings.json'), 'utf8'));
  check(r.ok && settings.hooks.Stop.length === 1 && settings.hooks.Stop[0].hooks[0].command === 'echo mine' && !settings.hooks.SessionStart && settings.hooks.Custom, 'adapter: disconnect removes only Xeni entries');
  const bad = path.join(temp, 'bad-config');
  fs.mkdirSync(bad);
  fs.writeFileSync(path.join(bad, 'settings.json'), '{ not json');
  r = await claude.connect({ folder: bad, profileId: 'claude-00000000', relayPath: relayCopy });
  check(!r.ok && fs.readFileSync(path.join(bad, 'settings.json'), 'utf8') === '{ not json', 'adapter: invalid settings.json refused and left untouched');

  // --- Parse ---
  const p1 = claude.parseHook('PreToolUse', { session_id: 's1', cwd: 'C:\\Users\\me\\proj', tool_name: 'Edit', tool_input: { file_path: 'C:\\secret\\dir\\file.js' } });
  check(p1.signal === 'tool' && p1.summary === 'Edit file.js', 'parse: tool summary uses the file name, not the path', p1.summary);
  const p2 = claude.parseHook('PreToolUse', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'npm run build -- --some-very-long-flag-that-goes-on-and-on' } });
  check(p2.summary.length <= 80 && p2.summary.startsWith('Bash: npm run build'), 'parse: command cut to 40 characters');
  const p3 = claude.parseHook('PermissionRequest', { session_id: 's1', tool_name: 'Bash', tool_input: { command: 'rm -rf x\u0007y' } });
  check(p3.signal === 'attention-permission' && !/[\u0000-\u001f]/.test(p3.request.summary), 'parse: permission request, control characters stripped');
  check(claude.parseHook('Notification', { session_id: 's1', notification_type: 'idle_prompt' }).signal === 'done', 'parse: idle prompt = done');
  check(claude.parseHook('Notification', { session_id: 's1', notification_type: 'permission_prompt' }).signal === 'attention-permission', 'parse: permission notice');
  check(claude.parseHook('StopFailure', { session_id: 's1', error: 'rate_limit' }).signal === 'attention-error', 'parse: StopFailure = error');
  check(claude.parseHook('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }).signal === 'ignore', 'parse: ordinary tool failures are not errors');
  const q = claude.parseHook('PreToolUse', { session_id: 's1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', header: 'h', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } });
  check(q.signal === 'attention-question' && q.request.options.join() === 'A,B' && q.request.answerable === false, 'parse: AskUserQuestion shown read-only with options');
  check(JSON.parse(claude.buildPermissionResponse(p3, 'allow').stdout).hookSpecificOutput.decision.behavior === 'allow', 'response: allow');
  const deny = claude.buildPermissionResponse(p3, 'deny');
  check(JSON.parse(deny.stdout).hookSpecificOutput.decision.behavior === 'deny' && deny.exitCode === 0, 'response: deny');

  // --- Hub ---
  const profiles = [{ profileId, agent: 'claude', name: 'Test', folder }];
  const saved = [];
  const updates = [];
  const hub = createHub({
    adapters: { claude }, store: { load: () => profiles, save: (l) => saved.push(l) }, relayPath: relayCopy, hubFile,
    onUpdate: (s) => updates.push({ at: Date.now(), s }),
  });
  const idle = createHub({ adapters: { claude }, store: { load: () => [], save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'idle', 'agent-hub.json'), onUpdate() {} });
  await idle.init();
  check(!fs.existsSync(path.join(temp, 'idle', 'agent-hub.json')), 'hub: no listener or hub file without a connected profile');
  await idle.stop();
  await hub.init();
  check(hub.snapshot().profiles[0].connected && fs.existsSync(hubFile), 'hub: startup repaired the hooks, listener running, hub file written');
  const info = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
  check(/^[0-9a-f]{64}$/.test(info.token) && info.pid === process.pid && info.port > 0, 'hub file: port, 32-byte hex token, pid');
  const { port, token } = info;

  const hook = (name, payload, t) => ({ payload: { session_id: 'sess-1', cwd: 'C:\\code\\myproj', ...payload }, agent: 'claude', profileId, hook: name, t });
  const send = (b) => request(port, token, b);
  check((await request(port, 'wrong', hook('Stop', {}))).status === 401, 'auth: wrong token = 401');
  check((await request(port, null, hook('Stop', {}))).status === 401, 'auth: no token = 401');
  check((await request(port, token, null, { raw: 'not json' })).status === 400, 'validation: bad JSON = 400');
  check((await request(port, token, { agent: 'claude' })).status === 400, 'validation: missing fields = 400');
  check((await request(port, token, null, { raw: JSON.stringify({ ...hook('Stop', {}), pad: 'x'.repeat(400 * 1024) }) })).status === 413, 'limits: oversized body = 413');
  check((await request(port, token, { ...hook('Stop', {}), profileId: 'claude-ffffffff' })).status === 204, 'unknown profile = 204');
  check((await request(port, token, { ...hook('Stop', {}), profileId: 'dev-mock' })).status === 204 && hub.snapshot().sessions.length === 0, 'dev-mock refused without XENI_AGENTS_DEV');

  const sess = () => hub.snapshot().sessions;
  check((await send(hook('SessionStart', {}, 1000))).status === 204 && sess()[0].state === 'done' && sess()[0].project === 'myproj', 'state: session start = done (project folder name only)');
  await send(hook('UserPromptSubmit', {}, 1100));
  check(sess()[0].state === 'working', 'state: prompt = working');
  await send(hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 1200));
  check(sess()[0].tool === 'Bash' && sess()[0].summary === 'Bash: ls', 'state: tool event sets tool and summary');
  await send(hook('Stop', {}, 1300));
  check(sess()[0].state === 'done' && !sess()[0].tool, 'state: Stop = done');
  await send(hook('PreToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.txt' } }, 1250));
  check(sess()[0].state === 'done', 'ordering: a late older status hook is ignored');

  // Permission: held, then allowed.
  let heldPromise = request(port, token, hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'echo hi', description: 'say hi' } }, 1400));
  check(await until(() => hub.snapshot().pending.length === 1), 'permission: request held');
  let snap = hub.snapshot();
  check(snap.sessions[0].state === 'attention' && snap.sessions[0].attentionKind === 'permission' && snap.sessions[0].pendingRequestId === snap.pending[0].requestId && snap.overall === 'attention', 'permission: session attention with pendingRequestId');
  check(snap.pending[0].answerable && snap.pending[0].summary === 'echo hi' && snap.pending[0].detail.includes('say hi'), 'permission: request fields');
  check((await send(hook('Notification', { notification_type: 'permission_prompt' }, 1500))).status === 204 && hub.snapshot().pending.length === 1, 'permission: the notice while held adds nothing');
  check(hub.resolve({ requestId: snap.pending[0].requestId, decision: 'allow' }).ok, 'permission: resolve ok');
  let held = await heldPromise;
  check(held.status === 200 && JSON.parse(JSON.parse(held.body).stdout).hookSpecificOutput.decision.behavior === 'allow', 'permission: held request answered 200 with the allow JSON');
  check(sess()[0].state === 'working' && hub.snapshot().pending.length === 0, 'permission: session back to working');
  check(!hub.resolve({ requestId: snap.pending[0].requestId, decision: 'allow' }).ok && !hub.resolve({ requestId: 'zz', decision: 'allow' }).ok, 'permission: a second or bad resolve fails');

  // Cancel: the agent goes away.
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/v1/hook', method: 'POST', headers: { 'X-Xeni-Token': token, 'Content-Type': 'application/json' } });
    req.on('error', () => {});
    req.end(JSON.stringify(hook('PermissionRequest', { tool_name: 'Edit', tool_input: { file_path: 'x.js' } }, 1600)));
    until(() => hub.snapshot().pending.length === 1).then(() => { req.destroy(); resolve(); });
  });
  check(await until(() => hub.snapshot().pending.length === 0 && sess()[0].state === 'working'), 'permission: dropped connection cancels the request');

  // Several held requests in one session (subagents share the parent session id).
  const multi = [1, 2, 3].map((n) => request(port, token, hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: `multi ${n}` } }, 1650 + n)));
  check(await until(() => hub.snapshot().pending.length === 3), 'multi: three held requests in one session, each with its own requestId');
  snap = hub.snapshot();
  check(new Set(snap.pending.map((p) => p.requestId)).size === 3 && snap.sessions[0].pendingRequestId === snap.pending[0].requestId && snap.pending[0].summary === 'multi 1', 'multi: pendingRequestId points to the oldest');
  hub.resolve({ requestId: snap.pending[0].requestId, decision: 'allow' });
  check((await multi[0]).status === 200 && sess()[0].state === 'attention' && sess()[0].pendingRequestId === snap.pending[1].requestId && hub.snapshot().pending.length === 2, 'multi: resolving one keeps the session in attention, pointing to the next oldest');
  hub.resolve({ requestId: snap.pending[1].requestId, decision: 'deny' });
  check(sess()[0].state === 'attention' && sess()[0].pendingRequestId === snap.pending[2].requestId, 'multi: still attention while one is left');
  await send(hook('UserPromptSubmit', {}, 1690));
  check((await multi[2]).status === 204 && hub.snapshot().pending.length === 0 && sess()[0].state === 'working', 'multi: UserPromptSubmit closes the rest with 204');
  await multi[1];

  // Stale held request: a Stop ends it with 204.
  heldPromise = request(port, token, hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'x' } }, 1700));
  await until(() => hub.snapshot().pending.length === 1);
  await send(hook('Stop', {}, 1800));
  check((await heldPromise).status === 204 && hub.snapshot().pending.length === 0 && sess()[0].state === 'done', 'permission: Stop ends a held request with 204');

  // Question: shown read-only, cleared by the next tool.
  await send(hook('PreToolUse', { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?', header: 'h', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } }, 1900));
  snap = hub.snapshot();
  check(snap.sessions[0].attentionKind === 'question' && snap.pending[0].kind === 'question' && snap.pending[0].answerable === false && snap.pending[0].options.length === 2, 'question: attention/question with a read-only request');
  check(!hub.answer({ requestId: snap.pending[0].requestId, option: 'A' }).ok, 'question: answering is refused (not proven for Claude Code)');
  await send(hook('PostToolUse', { tool_name: 'AskUserQuestion' }, 2000));
  check(sess()[0].state === 'working' && hub.snapshot().pending.length === 0, 'question: PostToolUse clears it');

  // Error: until the next prompt; idle does not clear it; tool failures are not errors.
  await send(hook('StopFailure', { error: 'rate_limit' }, 2100));
  check(sess()[0].attentionKind === 'error' && sess()[0].summary === 'Rate limit reached', 'error: StopFailure = attention/error');
  await send(hook('Notification', { notification_type: 'idle_prompt' }, 2200));
  await send(hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 2250));
  check(sess()[0].attentionKind === 'error', 'error: idle and tool events do not clear it');
  await send(hook('UserPromptSubmit', {}, 2300));
  check(sess()[0].state === 'working' && !sess()[0].attentionKind, 'error: the next prompt clears it');

  // Notification-only permission (no held request) and idle = done.
  await send(hook('Notification', { notification_type: 'permission_prompt' }, 2400));
  check(sess()[0].attentionKind === 'permission' && !sess()[0].pendingRequestId, 'permission notice with no request: attention/permission, no request');
  await send(hook('Notification', { notification_type: 'idle_prompt' }, 2500));
  check(sess()[0].state === 'done', 'idle prompt = done, not attention');

  // Overall with several sessions.
  const other2 = (id, name, extra, t) => send({ payload: { session_id: id, cwd: 'C:\\x\\two', ...extra }, agent: 'claude', profileId, hook: name, t });
  await other2('sess-2', 'UserPromptSubmit', {}, 3000);
  check(hub.snapshot().overall === 'mixed', 'overall: working + done = mixed');
  await other2('sess-1', 'UserPromptSubmit', {}, 3100);
  check(hub.snapshot().overall === 'working', 'overall: all working = working');
  await other2('sess-1', 'Stop', {}, 3200); await other2('sess-2', 'Stop', {}, 3300);
  check(hub.snapshot().overall === 'done', 'overall: all done = done');
  await other2('sess-2', 'SessionEnd', {}, 3400);
  check(hub.snapshot().sessions.length === 1, 'state: session end removes the session');
  await other2('sess-2', 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 3350);
  check(hub.snapshot().sessions.length === 1, 'ordering: a late event does not bring an ended session back');

  // Cap of 20 pending requests.
  const held20 = [];
  for (let i = 0; i < 20; i++) held20.push(request(port, token, { payload: { session_id: `cap-${i}`, cwd: 'C:\\c', tool_name: 'Bash', tool_input: { command: `c${i}` } }, agent: 'claude', profileId, hook: 'PermissionRequest', t: 5000 + i }));
  check(await until(() => hub.snapshot().pending.length === 20), 'cap: 20 requests held');
  const over = await request(port, token, { payload: { session_id: 'cap-over', cwd: 'C:\\c', tool_name: 'Bash', tool_input: { command: 'x' } }, agent: 'claude', profileId, hook: 'PermissionRequest', t: 6000 });
  check(over.status === 204 && hub.snapshot().pending.length === 20, 'cap: the 21st request gets 204 (no decision)');
  const capSession = hub.snapshot().sessions.find((s) => s.sessionId === 'cap-over');
  check(capSession && capSession.attentionKind === 'permission' && !capSession.pendingRequestId, 'cap: that session is attention/permission without a request');

  // Updates are coalesced to at most 10 a second.
  const times = updates.map((u) => u.at);
  let tooFast = 0;
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] < 90) tooFast++;
  check(tooFast === 0, 'updates: at most 10 per second', `${tooFast} closer than 90 ms of ${times.length}`);

  // --- The relay itself ---
  const statusInput = JSON.stringify({ session_id: 'relay-1', cwd: 'C:\\r\\proj', tool_name: 'Read', tool_input: { file_path: 'f.txt' } });
  let res = await runRelay(['claude', profileId, 'PreToolUse'], statusInput);
  check(res.code === 0 && res.out === '' && res.err === '' && res.ms < 1500, `relay: status hook prints nothing, exit 0 (${res.ms} ms)`);
  check(await until(() => hub.snapshot().sessions.some((s) => s.sessionId === 'relay-1' && s.summary === 'Read f.txt')), 'relay: status hook reached the hub (path with spaces)');
  res = await runRelay(['claude'], statusInput);
  check(res.code === 0 && res.out === '', 'relay: missing arguments = silent exit 0');
  res = await runRelay(['claude', 'bad id!', 'Stop'], statusInput);
  check(res.code === 0 && res.out === '', 'relay: malformed arguments = silent exit 0');
  res = await runRelay(['claude', profileId, 'Stop'], 'not json');
  check(res.code === 0 && res.out === '', 'relay: garbage stdin = silent exit 0');

  // Permission through the relay: answered by the hub; also a bigger payload with non-ASCII text.
  const permInput = JSON.stringify({ session_id: 'relay-2', cwd: 'C:\\r\\proj', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'echo "h\u00e9llo \u4e16\u754c"' } });
  const relayPerm = spawn(relayCopy, ['claude', profileId, 'PermissionRequest'], { env: { ...process.env, APPDATA: appData }, windowsHide: true });
  let permOut = '';
  relayPerm.stdout.on('data', (d) => { permOut += d; });
  const permExit = new Promise((resolve) => relayPerm.on('close', resolve));
  relayPerm.stdin.end(permInput);
  // Free room under the cap first.
  for (const p of hub.snapshot().pending.slice(0, 3)) hub.resolve({ requestId: p.requestId, decision: 'deny' });
  check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'relay-2'), 5000), 'relay: PermissionRequest held by the hub');
  const rp = hub.snapshot().pending.find((p) => p.sessionId === 'relay-2');
  check(rp.summary.includes('h\u00e9llo \u4e16\u754c'), 'relay: UTF-8 text survives the trip');
  hub.resolve({ requestId: rp.requestId, decision: 'deny' });
  const permCode = await permExit;
  const permJson = JSON.parse(permOut);
  check(permCode === 0 && permJson.hookSpecificOutput.decision.behavior === 'deny', 'relay: prints the hub answer on stdout and exits with its code');

  // The Codex adapter's command form: cmd.exe /d /c call "<relay>" codex <profileId> <hook>.
  // The relay is a Windows-subsystem program: cmd must still wait for it and pass stdout through.
  const codexAdapter = (() => { try { return require('../src/main/agents/adapters/codex'); } catch { return null; } })();
  if (codexAdapter) {
    const codexFolder = path.join(temp, 'codex-home');
    fs.mkdirSync(codexFolder);
    const codexId = profileIdFor('codex', codexFolder);
    const made = await codexAdapter.connect({ folder: codexFolder, profileId: codexId, relayPath: relayCopy });
    const files = fs.readdirSync(codexFolder);
    const hooksFile = files.find((n) => /hooks\.json$/.test(n));
    const text = hooksFile ? fs.readFileSync(path.join(codexFolder, hooksFile), 'utf8') : '';
    const cmdLine = (JSON.parse(text || '{}').hooks?.PermissionRequest?.[0]?.hooks?.[0]) || {};
    check(made.ok && cmdLine.command === `"${relayCopy}" codex ${codexId} PermissionRequest`, 'codex adapter: command is "<relay>" codex <profileId> <hook>', made.error || cmdLine.command);
    check(cmdLine.commandWindows === `cmd.exe /d /c call ${cmdLine.command}`, 'codex adapter: Windows command is cmd.exe /d /c call <command>');
    check(JSON.stringify(cmdLine.command?.match(/^"(.+)" (\w+) (\S+) (\w+)$/)?.slice(2)) === JSON.stringify(['codex', codexId, 'PermissionRequest']), 'adapters agree: relay arguments are (agent, profileId, hook)');
  }
  const viaCmd = spawn('cmd.exe', ['/d', '/s', '/c', `call "${relayCopy}" claude ${profileId} PermissionRequest`], { env: { ...process.env, APPDATA: appData }, windowsHide: true, windowsVerbatimArguments: true });
  let cmdOut = '';
  viaCmd.stdout.on('data', (d) => { cmdOut += d; });
  const cmdExit = new Promise((resolve) => viaCmd.on('close', resolve));
  viaCmd.stdin.end(JSON.stringify({ session_id: 'relay-cmd', cwd: 'C:\\r', tool_name: 'Bash', tool_input: { command: 'via cmd' } }));
  check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'relay-cmd'), 5000), 'cmd call: PermissionRequest held through cmd.exe /c call');
  await sleep(1200); // cmd must still be waiting for the relay
  check(viaCmd.exitCode === null, 'cmd call: cmd waits for the relay (does not return early)');
  hub.resolve({ requestId: hub.snapshot().pending.find((p) => p.sessionId === 'relay-cmd').requestId, decision: 'allow' });
  const cmdCode = await cmdExit;
  check(cmdCode === 0 && cmdOut.includes('"behavior":"allow"'), 'cmd call: answer printed on stdout through cmd', cmdOut);

  // Scan marks folders already added.
  const scanHub = createHub({ adapters: { claude: { ...claude, scan: async () => [
    { agent: 'claude', folder: folder.toUpperCase() + path.sep, suggestedName: 'Added', alreadyAdded: false },
    { agent: 'claude', folder: path.join(temp, 'not-added'), suggestedName: 'New', alreadyAdded: true },
  ] } }, store: { load: () => profiles, save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'scan', 'h.json'), onUpdate() {} });
  await scanHub.init();
  const scanned = await scanHub.scan();
  await scanHub.stop();
  check(scanned.length === 2 && scanned[0].alreadyAdded === true && scanned[1].alreadyAdded === false, 'scan: alreadyAdded set on each found profile (case and trailing slash ignored)');

  // Cancel through the relay: the agent kills it.
  const relayKill = spawn(relayCopy, ['claude', profileId, 'PermissionRequest'], { env: { ...process.env, APPDATA: appData }, windowsHide: true });
  relayKill.stdin.end(JSON.stringify({ session_id: 'relay-3', cwd: 'C:\\r', tool_name: 'Bash', tool_input: { command: 'sleep' } }));
  check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'relay-3'), 5000), 'relay: second PermissionRequest held');
  relayKill.kill();
  check(await until(() => !hub.snapshot().pending.some((p) => p.sessionId === 'relay-3')), 'relay: killing the relay cancels the request');

  // Xeni quits: held relays exit 0 silently.
  const relayQuit = spawn(relayCopy, ['claude', profileId, 'PermissionRequest'], { env: { ...process.env, APPDATA: appData }, windowsHide: true });
  let quitOut = '';
  relayQuit.stdout.on('data', (d) => { quitOut += d; });
  const quitExit = new Promise((resolve) => relayQuit.on('close', resolve));
  relayQuit.stdin.end(JSON.stringify({ session_id: 'relay-4', cwd: 'C:\\r', tool_name: 'Bash', tool_input: { command: 'sleep' } }));
  check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'relay-4'), 5000), 'relay: third PermissionRequest held');
  await hub.stop();
  check(!fs.existsSync(hubFile), 'quit: agent-hub.json deleted');
  check(await quitExit === 0 && quitOut === '', 'quit: held relay exits 0 and prints nothing');
  for (const h of held20) await h.catch(() => {});

  // Fail open: no hub file, then a stale file pointing at a closed port.
  res = await runRelay(['claude', profileId, 'PermissionRequest'], permInput);
  check(res.code === 0 && res.out === '' && res.ms < 1500, `fail-open: no hub file, permission hook exits 0 at once (${res.ms} ms)`);
  fs.mkdirSync(xeniDir, { recursive: true });
  fs.writeFileSync(hubFile, JSON.stringify({ port: 1, token: 'a'.repeat(64), pid: 1 }));
  res = await runRelay(['claude', profileId, 'PermissionRequest'], permInput);
  check(res.code === 0 && res.out === '' && res.ms < 1500, `fail-open: stale hub file (connection refused) exits 0 at once (${res.ms} ms)`);
  res = await runRelay(['claude', profileId, 'Stop'], statusInput);
  check(res.code === 0 && res.out === '', 'fail-open: status hook with a stale hub file prints nothing');
  // Debug log is opt-in.
  check(!fs.existsSync(path.join(xeniDir, 'agent-debug.log')), 'debug log: not written by default');
  await runRelay(['claude', profileId, 'Stop'], statusInput, { XENI_AGENT_DEBUG: '1' });
  check(fs.existsSync(path.join(xeniDir, 'agent-debug.log')), 'debug log: written with XENI_AGENT_DEBUG=1');

  fs.rmSync(temp, { recursive: true, force: true });
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
})().catch((err) => {
  console.error('selftest crashed:', err);
  process.exit(1);
});

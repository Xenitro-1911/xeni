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
  check(settings.hooks.PostToolUse.some((g) => !g.matcher && g.hooks[0].async === true) && settings.hooks.PostToolUseFailure[0].hooks[0].async === true, 'adapter: PostToolUse and PostToolUseFailure for all tools, status only');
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
  check(claude.parseHook('PostToolUseFailure', { session_id: 's1', tool_name: 'Bash' }).signal === 'tool-done', 'parse: ordinary tool failures are not errors (the call is over)');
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
  check(snap.pending[0].answerable && snap.pending[0].summary.length <= 80 && snap.pending[0].summary === 'echo hi' && snap.pending[0].detail === 'echo hi' && !snap.pending[0].truncated, 'permission: request fields (short command: full detail, not truncated)');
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

  // --- Follow-up round: closing rules, subagents, idle, oversize, detail, forgetOnly ---
  const byId = (id) => hub.snapshot().sessions.find((x) => x.sessionId === id);
  const hookFor = (id, name, payload, t) => ({ payload: { session_id: id, cwd: 'C:\\code\\other', ...payload }, agent: 'claude', profileId, hook: name, t });
  {
    // An idle notice ("done") and a subagent's Stop close nothing; the session's own Stop does.
    const held = request(port, token, hookFor('rule-1', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'keep me' } }, 7000));
    check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'rule-1')), 'rules: request held');
    await send(hookFor('rule-1', 'Notification', { notification_type: 'idle_prompt' }, 7001));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'rule-1') && byId('rule-1').state === 'attention', 'rules: an idle notice never drops a held request');
    await send(hookFor('rule-1', 'Stop', { agent_id: 'sub-1' }, 7002));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'rule-1') && byId('rule-1').state === 'attention', 'rules: a subagent Stop does not close the parent request or finish the session');
    await send(hookFor('rule-1', 'StopFailure', { error: 'rate_limit' }, 7004));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'rule-1'), 'rules: an error hook leaves a held request alone');
    await send(hookFor('rule-1', 'Stop', {}, 7005));
    check((await held).status === 204 && !hub.snapshot().pending.some((p) => p.sessionId === 'rule-1'), "rules: the session's own Stop closes it with 204");
    await send(hookFor('rule-1', 'SessionEnd', {}, 7006));
  }
  {
    // The full command, the full path and the plan reach the request; truncated says when cut.
    const longCommand = `echo ${'x'.repeat(700)}`;
    const a = request(port, token, hookFor('detail-1', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: longCommand } }, 7100));
    const b = request(port, token, hookFor('detail-2', 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'C:\\Users\\me\\proj\\secret\\config.json' } }, 7101));
    const c = request(port, token, hookFor('detail-3', 'PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: { plan: 'Step 1: do the thing' } }, 7102));
    check(await until(() => hub.snapshot().pending.filter((p) => p.sessionId.startsWith('detail-')).length === 3), 'detail: three requests held');
    const pd = (id) => hub.snapshot().pending.find((p) => p.sessionId === id);
    check(pd('detail-1').summary.length <= 80 && pd('detail-1').detail.length === 600 && pd('detail-1').truncated === true, 'detail: a long command is cut at 600 characters and marked truncated');
    check(pd('detail-2').detail === 'C:\\Users\\me\\proj\\secret\\config.json' && !pd('detail-2').truncated && pd('detail-2').summary === 'Write config.json', 'detail: a file tool carries the full path, the summary only the name');
    check(pd('detail-3').detail === 'Step 1: do the thing' && !pd('detail-3').truncated, 'detail: ExitPlanMode carries the start of the plan');
    for (const id of ['detail-1', 'detail-2', 'detail-3']) { await send(hookFor(id, 'Stop', {}, 7200)); await send(hookFor(id, 'SessionEnd', {}, 7201)); }
    await Promise.all([a, b, c]);
  }
  {
    // Oversize events (the relay forwards only the hook, session id and folder).
    const over = (id, name) => send({ payload: { session_id: id, cwd: 'C:\\code\\big' }, oversize: true, agent: 'claude', profileId, hook: name, t: 7300 });
    await send(hookFor('big-1', 'UserPromptSubmit', {}, 7290));
    check(byId('big-1').state === 'working', 'oversize: working before');
    check((await over('big-1', 'Stop')).status === 204 && byId('big-1').state === 'done', 'oversize: a Stop becomes done');
    check((await over('big-1', 'PermissionRequest')).status === 204 && byId('big-1').state === 'done', 'oversize: a PermissionRequest is no decision (204)');
    check((await over('big-1', 'SessionEnd')).status === 204 && !byId('big-1'), 'oversize: a SessionEnd ends the session');
    // Through the real relay: stdin larger than 256 KB.
    const bigStop = JSON.stringify({ session_id: 'big-2', cwd: 'C:\\code\\big2', hook_event_name: 'Stop', last_assistant_message: 'y'.repeat(300 * 1024) });
    await send(hookFor('big-2', 'UserPromptSubmit', {}, 7400));
    const viaRelay = await runRelay(['claude', profileId, 'Stop'], bigStop);
    check(viaRelay.code === 0 && viaRelay.out === '', 'oversize: the relay prints nothing and exits 0');
    check(await until(() => byId('big-2') && byId('big-2').state === 'done'), 'oversize: the relay told the hub (a lost Stop no longer leaves "working")');
    const bigPerm = await runRelay(['claude', profileId, 'PermissionRequest'], JSON.stringify({ session_id: 'big-3', tool_name: 'Write', tool_input: { content: 'z'.repeat(300 * 1024) } }));
    check(bigPerm.code === 0 && bigPerm.out === '' && !hub.snapshot().pending.some((p) => p.sessionId === 'big-3'), 'oversize: an oversize PermissionRequest falls back to the terminal');
    await send(hookFor('big-2', 'SessionEnd', {}, 7500));
  }
  {
    // A working session with no events for 5 minutes (and no request) becomes done.
    let clock = Date.now();
    const quiet = createHub({ adapters: { claude }, store: { load: () => profiles, save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'quiet', 'h.json'), onUpdate() {}, now: () => clock });
    await quiet.init();
    const qi = quiet.info();
    const qsend = (name, payload, t) => request(qi.port, qi.token, { payload: { session_id: 'q-1', cwd: 'C:\\q', ...payload }, agent: 'claude', profileId, hook: name, t });
    await qsend('UserPromptSubmit', {}, 100);
    check(quiet.snapshot().sessions[0].state === 'working', 'idle: working');
    clock += 4 * 60 * 1000; quiet.expireNow();
    check(quiet.snapshot().sessions[0].state === 'working', 'idle: still working after 4 minutes');
    clock += 90 * 1000; quiet.expireNow();
    check(quiet.snapshot().sessions[0].state === 'done', 'idle: done after 5 minutes without events');
    await qsend('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 200);
    check(quiet.snapshot().sessions[0].state === 'working', 'idle: a new event makes it working again');
    clock += 3 * 60 * 60 * 1000; quiet.expireNow();
    check(quiet.snapshot().sessions.length === 0, 'idle: removed after two hours');
    await quiet.stop();
  }
  {
    // forgetOnly with a broken settings file; manual connect refuses a folder that is not a config folder.
    const brokenFolder = path.join(temp, 'broken-config');
    fs.mkdirSync(brokenFolder);
    fs.writeFileSync(path.join(brokenFolder, 'settings.json'), '{}');
    const h2 = createHub({ adapters: { claude }, store: { load: () => [], save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'h2', 'h.json'), onUpdate() {} });
    await h2.init();
    const plain = path.join(temp, 'just-a-project');
    fs.mkdirSync(plain);
    const refused = await h2.connect({ agent: 'claude', folder: plain, name: 'x' });
    check(!refused.ok && /doesn't look like a Claude Code config folder/.test(refused.error) && !fs.existsSync(path.join(plain, 'settings.json')), 'connect: a folder without agent markers is refused, nothing written');
    const made = await h2.connect({ agent: 'claude', folder: brokenFolder, name: 'Broken' });
    check(made.ok, 'connect: a real config folder is accepted');
    fs.writeFileSync(path.join(brokenFolder, 'settings.json'), '{ broken');
    const refusedRemove = await h2.remove({ profileId: made.profile.profileId });
    check(!refusedRemove.ok && h2.snapshot().profiles.length === 1, 'remove: a broken settings file blocks a normal remove');
    const forgot = await h2.remove({ profileId: made.profile.profileId, forgetOnly: true });
    check(forgot.ok && h2.snapshot().profiles.length === 0 && fs.readFileSync(path.join(brokenFolder, 'settings.json'), 'utf8') === '{ broken', 'remove: forgetOnly forgets the profile and leaves the file untouched');
    await h2.stop();
  }
  {
    // The Codex trust note stays until activity from the profile was seen (and that is remembered).
    const codexFolder = path.join(temp, 'codex-trust');
    fs.mkdirSync(codexFolder);
    const codexId = profileIdFor('codex', codexFolder);
    const trust = "Run /hooks once in Codex to review and trust Xeni's hooks.";
    const fakeCodex = { agent: 'codex', scan: async () => [], connect: async () => ({ ok: true, notes: [trust] }), disconnect: async () => ({ ok: true }), isConnected: async () => true,
      parseHook: (name, payload) => ({ sessionId: payload.session_id, cwd: '', signal: name === 'Stop' ? 'done' : 'working' }), buildPermissionResponse: () => ({ stdout: '', exitCode: 0 }) };
    const saves = [];
    const mk = (seen) => createHub({ adapters: { codex: fakeCodex }, store: { load: () => [{ profileId: codexId, agent: 'codex', name: 'C', folder: codexFolder, seenActivity: seen }], save: (l) => saves.push(l) }, relayPath: relayCopy, hubFile: path.join(temp, 'ct', 'h.json'), onUpdate() {} });
    const ct = mk(false);
    await ct.init();
    check(ct.snapshot().profiles[0].notes.includes(trust), 'trust note: shown after a restart while no activity was seen');
    const ci = ct.info();
    await request(ci.port, ci.token, { payload: { session_id: 'cx' }, agent: 'codex', profileId: codexId, hook: 'UserPromptSubmit', t: 1 });
    check(!ct.snapshot().profiles[0].notes.includes(trust) && saves.some((l) => l[0].seenActivity === true), 'trust note: gone after the first hook, and remembered');
    await ct.stop();
    const ct2 = mk(true);
    await ct2.init();
    check(!ct2.snapshot().profiles[0].notes.includes(trust), 'trust note: not shown again once activity was seen');
    await ct2.stop();
  }
  {
    // A stale agent-hub.json (its process is gone) is deleted at start.
    const staleFile = path.join(temp, 'stale', 'agent-hub.json');
    fs.mkdirSync(path.dirname(staleFile));
    fs.writeFileSync(staleFile, JSON.stringify({ port: 1, token: 'a'.repeat(64), pid: 2147483000 }));
    const sh = createHub({ adapters: { claude }, store: { load: () => [], save() {} }, relayPath: relayCopy, hubFile: staleFile, onUpdate() {} });
    await sh.init();
    check(!fs.existsSync(staleFile), 'hub file: a stale file from a crashed Xeni is deleted at start');
    await sh.stop();
  }
  {
    // Claude settings: the first backup is kept for good; a file changed since it was read is refused.
    const { writeJson, readJson } = require('../src/main/agents/config-file');
    const cf = path.join(temp, 'cfg-guard');
    fs.mkdirSync(cf);
    const file = path.join(cf, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ original: true }));
    for (let i = 0; i < 5; i++) {
      const read = await readJson(file);
      await writeJson(file, { ...read.data, [`n${i}`]: i }, read.text);
      await sleep(1100);
    }
    const first = path.join(cf, 'settings.json.xeni-first-backup');
    check(fs.existsSync(first) && Object.keys(JSON.parse(fs.readFileSync(first, 'utf8'))).join() === 'original', 'backups: the first, untouched copy is kept permanently');
    check(fs.readdirSync(cf).filter((n) => n.includes('.xeni-backup-')).length <= 3, 'backups: later ones are capped at three');
    const read = await readJson(file);
    fs.writeFileSync(file, JSON.stringify({ ...read.data, someoneElse: true }));
    let refused = null;
    try { await writeJson(file, { ...read.data, ours: true }, read.text); } catch (err) { refused = err; }
    check(refused && refused.code === 'XENI_CHANGED' && JSON.parse(fs.readFileSync(file, 'utf8')).someoneElse === true, 'guard: a file changed since it was read is not overwritten');
  }

  {
    // The user answers in the agent's own terminal: the held request closes (204 to its relay).
    const toolUse = (id, name, input) => ({ tool_use_id: id, tool_name: name, tool_input: input });
    // 1. PostToolUse with the same tool_use_id (linked through the PreToolUse that came first).
    await send(hookFor('away-1', 'PreToolUse', toolUse('toolu_A', 'Bash', { command: 'make' }), 8000));
    const heldA = request(port, token, hookFor('away-1', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'make' } }, 8010));
    check(await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'away-1')), 'answered elsewhere: request held');
    await send(hookFor('away-1', 'PostToolUse', { ...toolUse('toolu_OTHER', 'Bash', { command: 'other' }), agent_id: 'sub-9' }, 8020));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'away-1'), 'answered elsewhere: a subagent hook for another call does not close it');
    await send(hookFor('away-1', 'PostToolUse', toolUse('toolu_A', 'Bash', { command: 'make' }), 8030));
    const closedA = await heldA;
    check(closedA.status === 204 && !hub.snapshot().pending.some((p) => p.sessionId === 'away-1'), 'answered elsewhere: PostToolUse with the same tool_use_id closes it, 204 to the held connection');
    check(byId('away-1').state === 'working', 'answered elsewhere: the session carries on working');
    check(!hub.resolve({ requestId: 'e'.repeat(16), decision: 'allow' }).ok, 'answered elsewhere: a click on a closed request does nothing (no error)');
    // 2. no tool_use_id on the event: the oldest held request for the same tool name.
    const heldB1 = request(port, token, hookFor('away-2', 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'a.txt' } }, 8100));
    await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'away-2'));
    const heldB2 = request(port, token, hookFor('away-2', 'PermissionRequest', { tool_name: 'Write', tool_input: { file_path: 'b.txt' } }, 8101));
    await until(() => hub.snapshot().pending.filter((p) => p.sessionId === 'away-2').length === 2);
    await send(hookFor('away-2', 'PostToolUseFailure', { tool_name: 'Write' }, 8110));
    check((await heldB1).status === 204 && hub.snapshot().pending.filter((p) => p.sessionId === 'away-2').length === 1, 'answered elsewhere: without a call id the oldest request for that tool closes');
    // 3. a PreToolUse for a different call closes older requests; a subagent PreToolUse does not.
    await send(hookFor('away-2', 'PreToolUse', { ...toolUse('toolu_S', 'Read', { file_path: 'x' }), agent_id: 'sub-1' }, 8120));
    check(hub.snapshot().pending.filter((p) => p.sessionId === 'away-2').length === 1, 'answered elsewhere: a subagent PreToolUse closes nothing');
    await send(hookFor('away-2', 'PreToolUse', toolUse('toolu_N', 'Read', { file_path: 'x' }), 8130));
    check((await heldB2).status === 204 && !hub.snapshot().pending.some((p) => p.sessionId === 'away-2'), 'answered elsewhere: a PreToolUse for a different call closes older requests');
    // 4. PreToolUse for the same call (the request own call) does not close it.
    const heldC = request(port, token, hookFor('away-3', 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'same' } }, 8200));
    await until(() => hub.snapshot().pending.some((p) => p.sessionId === 'away-3'));
    await send(hookFor('away-3', 'PreToolUse', toolUse('toolu_C', 'Bash', { command: 'same' }), 8190));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'away-3'), 'answered elsewhere: the same call does not close its own request');
    await send(hookFor('away-3', 'Stop', { agent_id: 'sub-2' }, 8210));
    check(hub.snapshot().pending.some((p) => p.sessionId === 'away-3'), 'answered elsewhere: a subagent Stop closes nothing');
    await send(hookFor('away-3', 'UserPromptSubmit', {}, 8220));
    check((await heldC).status === 204, 'answered elsewhere: UserPromptSubmit closes it');
    for (const id of ['away-1', 'away-2', 'away-3']) await send(hookFor(id, 'SessionEnd', {}, 8300));
    // 5. Codex shape: PreModelRequest from the session closes an older held request, a subagent one does not.
    const fakeCodex = { agent: 'codex', scan: async () => [], connect: async () => ({ ok: true }), disconnect: async () => ({ ok: true }), isConnected: async () => true,
      parseHook: (name, payload) => ({ sessionId: payload.session_id, cwd: '', signal: name === 'PermissionRequest' ? 'attention-permission' : name === 'PreModelRequest' ? 'working' : name === 'Stop' ? 'done' : 'tool', tool: payload.tool_name, summary: 'x', request: name === 'PermissionRequest' ? { tool: payload.tool_name, summary: 'x', answerable: true } : undefined }),
      buildPermissionResponse: () => ({ stdout: '{}', exitCode: 0 }) };
    const cfolder = path.join(temp, 'codex-away');
    fs.mkdirSync(cfolder);
    const cid = profileIdFor('codex', cfolder);
    const ch = createHub({ adapters: { codex: fakeCodex }, store: { load: () => [{ profileId: cid, agent: 'codex', name: 'C', folder: cfolder }], save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'cw', 'h.json'), onUpdate() {} });
    await ch.init();
    const ci = ch.info();
    const cpost = (name, payload, t) => request(ci.port, ci.token, { payload: { session_id: 'cx', ...payload }, agent: 'codex', profileId: cid, hook: name, t });
    const heldX = cpost('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 100);
    await until(() => ch.snapshot().pending.length === 1);
    await cpost('PreModelRequest', { agent_id: 'sub' }, 110);
    check(ch.snapshot().pending.length === 1, 'codex: a subagent PreModelRequest does not close it');
    await cpost('PreModelRequest', {}, 120);
    check((await heldX).status === 204 && ch.snapshot().pending.length === 0, 'codex: PreModelRequest from the session closes the older request');
    await ch.stop();
  }
  {
    // Migration: a profile connected with the old hook list gets the new PostToolUse entries on repair; other hooks and the first backup stay.
    const mfolder = path.join(temp, 'migrate-config');
    fs.mkdirSync(mfolder);
    const mid = profileIdFor('claude', mfolder);
    const oldEntry = (event, extra = {}) => ({ hooks: [{ type: 'command', command: relayCopy, args: ['claude', mid, event], timeout: 5, onFailure: 'continue', async: true }], ...extra });
    const mine = { type: 'command', command: 'echo mine' };
    fs.writeFileSync(path.join(mfolder, 'settings.json'), JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [mine] }, oldEntry('PostToolUse', { matcher: 'AskUserQuestion' })], Stop: [oldEntry('Stop')] } }, null, 2));
    check(await claude.isConnected({ folder: mfolder, profileId: mid, relayPath: relayCopy }) === false, 'migrate: an old hook list is not connected');
    fs.writeFileSync(path.join(mfolder, 'settings.json.xeni-first-backup'), 'PRISTINE');
    const mh = createHub({ adapters: { claude }, store: { load: () => [{ profileId: mid, agent: 'claude', name: 'M', folder: mfolder }], save() {} }, relayPath: relayCopy, hubFile: path.join(temp, 'mh', 'h.json'), onUpdate() {} });
    await mh.init();
    const migrated = JSON.parse(fs.readFileSync(path.join(mfolder, 'settings.json'), 'utf8'));
    check(mh.snapshot().profiles[0].connected && await claude.isConnected({ folder: mfolder, profileId: mid, relayPath: relayCopy }), 'migrate: startup repair installs the new hooks');
    check(migrated.hooks.PostToolUse.some((g) => g.matcher === 'Edit' && g.hooks[0].command === 'echo mine') && migrated.hooks.PostToolUse.filter((g) => g.hooks.some((h) => h.command === relayCopy)).length === 1 && !!migrated.hooks.PostToolUseFailure, 'migrate: the old AskUserQuestion-only entry is replaced, unrelated hooks kept');
    check(fs.readFileSync(path.join(mfolder, 'settings.json.xeni-first-backup'), 'utf8') === 'PRISTINE' && fs.readdirSync(mfolder).some((n) => n.includes('.xeni-backup-')), 'migrate: the first backup is untouched and a normal backup was made');
    await mh.stop();
  }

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

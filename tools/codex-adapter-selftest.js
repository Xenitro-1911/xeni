'use strict';

// Development only: node tools/codex-adapter-selftest.js
// No Codex session, authentication, model request, or trust mutation is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const adapter = require('../src/main/agents/adapters/codex');

const EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest',
  'Stop', 'PreModelRequest', 'PostModelRequest', 'SessionEnd', 'PostToolUse'];
const TRUST = "Run /hooks once in Codex to review and trust Xeni's hooks.";
// Fixtures follow the common/event input tables at:
// https://developers.openai.com/codex/hooks (checked 2026-11-18).
const common = { session_id: 'thr_123', transcript_path: '/workspace/.codex/rollout.jsonl',
  cwd: '/workspace', model: 'example-model', permission_mode: 'default' };
const fixtures = {
  SessionStart: { ...common, hook_event_name: 'SessionStart', source: 'startup' },
  UserPromptSubmit: { ...common, hook_event_name: 'UserPromptSubmit', turn_id: 'turn_123', prompt: 'Check the tests' },
  PreToolUse: { ...common, hook_event_name: 'PreToolUse', turn_id: 'turn_123', tool_use_id: 'call_123',
    tool_name: 'Bash', tool_input: { command: 'echo hello' } },
  PermissionRequest: { ...common, hook_event_name: 'PermissionRequest', turn_id: 'turn_123',
    tool_name: 'Bash', tool_input: { command: 'echo hello', description: 'Needs approval' } },
  Stop: { ...common, hook_event_name: 'Stop', turn_id: 'turn_123',
    stop_hook_active: false, last_assistant_message: 'Finished' },
  PreModelRequest: { ...common, hook_event_name: 'PreModelRequest', turn_id: 'turn_123' },
  PostModelRequest: { ...common, hook_event_name: 'PostModelRequest', turn_id: 'turn_123',
    status: 'failed', error: 'Request failed', token_usage: null },
  // This is the SessionEnd example from the docs, with the shared model field.
  SessionEnd: { ...common, hook_event_name: 'SessionEnd', reason: 'other' },
  PostToolUse: { ...common, hook_event_name: 'PostToolUse', turn_id: 'turn_123', tool_use_id: 'call_123',
    tool_name: 'Bash', tool_input: { command: 'echo hello' }, tool_response: { output: 'hello', exit_code: 0 } }
};

async function checkParsing() {
  const signals = ['session-start', 'working', 'tool', 'attention-permission', 'done',
    'working', 'attention-error', 'session-end', 'tool-done'];
  for (const [index, event] of EVENTS.entries()) {
    const parsed = adapter.parseHook(event, fixtures[event]);
    assert.equal(parsed.signal, signals[index]);
    assert.equal(parsed.sessionId, 'thr_123');
    assert.equal(parsed.cwd, '/workspace');
    assert.equal(parsed.subagent, undefined);
    if (event !== 'PermissionRequest') {
      assert.deepEqual(adapter.buildPermissionResponse(parsed, 'allow'), { stdout: '', exitCode: 0 });
      assert.deepEqual(adapter.buildPermissionResponse(parsed, 'deny'), { stdout: '', exitCode: 0 });
      assert.equal(parsed.request, undefined);
    }
  }
  const permission = adapter.parseHook('PermissionRequest', fixtures.PermissionRequest);
  assert.equal(permission.summary, 'Bash echo hello');
  assert.deepEqual(permission.request, {
    tool: 'Bash', summary: 'Bash echo hello', detail: 'echo hello', answerable: true
  });
  for (const decision of ['allow', 'deny']) {
    const result = adapter.buildPermissionResponse(permission, decision);
    assert.equal(result.exitCode, 0);
    const expected = { behavior: decision };
    if (decision === 'deny') expected.message = 'Denied by the user in Xeni.';
    assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: {
      hookEventName: 'PermissionRequest', decision: expected
    } });
  }
  assert.deepEqual(adapter.buildPermissionResponse(permission, 'ask'), { stdout: '', exitCode: 0 });
  assert.deepEqual(adapter.buildPermissionResponse(null, 'allow'), { stdout: '', exitCode: 0 });
  for (const bad of [null, [], 'text', {}, { ...common, session_id: '' }]) {
    assert.equal(adapter.parseHook('PermissionRequest', bad), null);
  }
  assert.equal(adapter.parseHook('Stop', fixtures.PermissionRequest), null);
  assert.equal(adapter.parseHook('Question', common), null);
  assert.equal(adapter.parseHook('Notification', common), null);
  assert.equal(adapter.parseHook('PostModelRequest', { ...fixtures.PostModelRequest, status: 'completed' }).signal, 'ignore');
  assert.equal(adapter.parseHook('PostModelRequest', { ...fixtures.PostModelRequest, status: 'cancelled' }).signal, 'ignore');
  // Model hooks document agent_id when available; these are schema-based fixtures.
  for (const event of ['PreModelRequest', 'PostModelRequest']) {
    assert.equal(adapter.parseHook(event, { ...fixtures[event], agent_id: 'sub-123', agent_type: 'worker' }).subagent, true);
    for (const agent_id of [undefined, null, '', '   ', 123]) {
      assert.equal(adapter.parseHook(event, { ...fixtures[event], agent_id }).subagent, undefined);
    }
  }
  assert.equal(adapter.parseHook('Stop', { ...fixtures.Stop, thread_id: 'thread-123' }).subagent, undefined);
  const completed = adapter.parseHook('PostToolUse', fixtures.PostToolUse);
  assert.equal(completed.toolUseId, 'call_123');
  assert.equal(completed.tool, 'Bash');
  assert.equal(completed.request, undefined);
  assert.equal(adapter.parseHook('PreToolUse', fixtures.PreToolUse).toolUseId, completed.toolUseId);
  assert.equal(adapter.parseHook('PostToolUse', { ...fixtures.PostToolUse, agent_id: 'sub-123' }).subagent, true);
  for (const tool_use_id of [undefined, null, '', 123]) {
    const parsed = adapter.parseHook('PostToolUse', { ...fixtures.PostToolUse, tool_use_id });
    assert.equal(parsed.signal, 'tool-done');
    assert.equal(parsed.toolUseId, undefined);
  }

  const file = adapter.parseHook('PreToolUse', { ...fixtures.PreToolUse,
    tool_name: 'mcp__fs__read', tool_input: { file_path: 'C:\\private\\project\\file.js' } });
  assert.equal(file.summary, 'mcp__fs__read file.js');
  const patch = adapter.parseHook('PreToolUse', { ...fixtures.PreToolUse, tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: /private/project/file.js\n@@\n*** End Patch' } });
  assert.equal(patch.summary, 'apply_patch file.js');
  const long = adapter.parseHook('PermissionRequest', { ...fixtures.PermissionRequest,
    tool_name: 'T'.repeat(100), tool_input: { description: '\x1b[31m' + 'd'.repeat(1000) + '\x00' } });
  assert.ok(long.summary.length <= 80);
  assert.equal(long.request.detail.length, 600);
  assert.equal(long.request.truncated, true);
  assert.ok(!/[\x00-\x1f]/.test(long.request.detail));
  const command = adapter.parseHook('PreToolUse', { ...fixtures.PreToolUse,
    tool_input: { command: 'c'.repeat(100) } });
  assert.equal(command.summary, 'Bash ' + 'c'.repeat(40));
  const longCommand = adapter.parseHook('PermissionRequest', { ...fixtures.PermissionRequest,
    tool_input: { command: 'c'.repeat(601), description: 'Short description' } });
  assert.equal(longCommand.request.detail, 'c'.repeat(600));
  assert.equal(longCommand.request.truncated, true);
  const exactCommand = adapter.parseHook('PermissionRequest', { ...fixtures.PermissionRequest,
    tool_input: { command: 'c'.repeat(600) } });
  assert.equal(exactCommand.request.detail.length, 600);
  assert.equal(exactCommand.request.truncated, undefined);

  // Each call stays independent, including approvals sharing a parent session.
  const a = adapter.parseHook('PermissionRequest', fixtures.PermissionRequest);
  const b = adapter.parseHook('PermissionRequest', { ...fixtures.PermissionRequest,
    tool_name: 'mcp__fs__read', tool_input: { path: '/other/b.txt' } });
  assert.equal(a.sessionId, b.sessionId);
  adapter.parseHook('PreModelRequest', fixtures.PreModelRequest);
  assert.equal(JSON.parse(adapter.buildPermissionResponse(a, 'allow').stdout).hookSpecificOutput.decision.behavior, 'allow');
  assert.equal(JSON.parse(adapter.buildPermissionResponse(b, 'deny').stdout).hookSpecificOutput.decision.behavior, 'deny');
}

async function checkWindowsRunner(root, config, profileId) {
  if (process.platform !== 'win32') {
    console.log('SKIP: native Windows shell checks (requires Windows).');
    return;
  }
  // A copied Node executable serves as a harmless relay stand-in. Node treats
  // the first argument, "codex", as this local fixture script. The command
  // itself is exactly what connect wrote, including a relay path with spaces.
  const capture = path.join(root, 'capture.json');
  await fs.writeFile(path.join(root, 'codex'), `
    const fs = require('node:fs');
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.writeFileSync(process.env.XENI_TEST_CAPTURE, JSON.stringify({ args: process.argv.slice(2), input }));
    if (input.hook_event_name === 'PermissionRequest') process.stdout.write(process.env.XENI_TEST_RESPONSE);
  `);
  const comspec = process.env.COMSPEC || 'cmd.exe';
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const event of EVENTS) {
    const handler = config.hooks[event].at(-1).hooks[0];
    const parsed = adapter.parseHook(event, fixtures[event]);
    const response = adapter.buildPermissionResponse(parsed, 'allow').stdout;
    // Mirrors build_command in the official command_runner.rs: the fallback
    // cmd runner adds outer quotes with raw_arg; session PowerShell gets one
    // command string. This exercises shell execution, not a Codex session.
    for (const shell of ['cmd', 'cmd-override', 'powershell']) {
      const useCmd = shell.startsWith('cmd');
      const executable = useCmd ? comspec : powershell;
      const line = shell === 'cmd' ? handler.command : handler.commandWindows;
      const args = useCmd ? ['/d', '/s', '/c', `"${line}"`] :
        ['-NoProfile', '-NonInteractive', '-Command', handler.commandWindows];
      const result = spawnSync(executable, args, {
        cwd: root, input: JSON.stringify(fixtures[event]), encoding: 'utf8',
        timeout: 15000, windowsHide: true, windowsVerbatimArguments: useCmd,
        env: { ...process.env, XENI_TEST_CAPTURE: capture, XENI_TEST_RESPONSE: response }
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${shell} ${event}: ${result.stderr}`);
      assert.equal(result.stdout, response, `${shell} ${event} output`);
      const seen = JSON.parse(await fs.readFile(capture, 'utf8'));
      assert.deepEqual(seen.args, [profileId, event]);
      assert.deepEqual(seen.input, fixtures[event]);
      await fs.unlink(capture);
    }
  }
  console.log('PASS: all nine commands execute with spaces through native cmd and PowerShell runners.');
}

async function checkScan(root) {
  const home = path.join(root, 'fake home');
  await fs.mkdir(home);
  for (const folder of ['.codex', '.codex-work', '.codex_empty', '.codex-history', '.codex-hooks', 'custom']) {
    await fs.mkdir(path.join(home, folder));
  }
  await fs.writeFile(path.join(home, '.codex', 'config.toml'), '');
  await fs.mkdir(path.join(home, '.codex-work', 'sessions'));
  await fs.writeFile(path.join(home, '.codex-history', 'history.jsonl'), 'never read');
  await fs.writeFile(path.join(home, '.codex-hooks', 'hooks.json'), 'existence only, even invalid JSON');
  await fs.writeFile(path.join(home, 'custom', 'config.toml'), '');
  await fs.writeFile(path.join(home, '.codex-file'), 'not a directory');
  const originalHome = os.homedir;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalRead = fs.readFile;
  try {
    os.homedir = () => home;
    process.env.CODEX_HOME = path.join(home, 'custom');
    fs.readFile = () => { throw new Error('scan must never read file contents'); };
    for (const name of ['.codex', '.codex-work', '.codex-history', '.codex-hooks', 'custom']) {
      assert.equal(await adapter.looksLikeConfig(path.join(home, name)), true, name);
    }
    for (const name of ['.codex_empty', '.codex-file', 'missing']) {
      assert.equal(await adapter.looksLikeConfig(path.join(home, name)), false, name);
    }
    assert.equal(await adapter.looksLikeConfig(null), false);
    assert.equal(adapter.TRUST_NOTE, TRUST);
    const found = await adapter.scan();
    assert.equal(found.length, 5);
    assert.equal(found.find(item => item.folder === path.join(home, '.codex')).suggestedName, 'Codex (default)');
    assert.equal(found.find(item => item.folder.endsWith('.codex-work')).suggestedName, 'Codex (work)');
    process.env.CODEX_HOME = path.join(home, '.codex');
    assert.equal((await adapter.scan()).length, 4, 'duplicate CODEX_HOME omitted');
  } finally {
    os.homedir = originalHome;
    fs.readFile = originalRead;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
  }
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xeni-codex-selftest-'));
  try {
    const folder = path.join(root, 'config folder');
    await fs.mkdir(folder);
    const relayPath = path.join(root, 'Program Files', 'Xeni', 'XeniRelay.exe');
    await fs.mkdir(path.dirname(relayPath), { recursive: true });
    if (process.platform === 'win32') await fs.copyFile(process.execPath, relayPath);
    const profileId = 'codex-1234abcd';
    const options = { folder, profileId, relayPath };
    const file = path.join(folder, 'hooks.json');
    const original = Buffer.from('{\r\n  "description": "Unrelated hooks",\r\n  "hooks": {"Stop":[{"hooks":[{"type":"command","command":"echo keep me"}]}]},\r\n  "custom": {"keep":true}\r\n}\r\n');
    const toml = '# Inline hook detection only\r\n[[hooks.Stop]]\r\n';
    await fs.writeFile(file, original);
    await fs.writeFile(path.join(folder, 'config.toml'), toml);
    const result = await adapter.connect(options);
    assert.equal(result.ok, true, result.error);
    assert.ok(result.notes.includes(TRUST));
    assert.ok(result.notes.some(note => note.includes('merges')));
    assert.equal(await adapter.isConnected(options), true);
    assert.equal(await adapter.isConnected({ ...options, relayPath: path.join(root, 'Other Relay.exe') }), false);
    const installedBytes = await fs.readFile(file);
    const config = JSON.parse(installedBytes);
    assert.equal(config.hooks.Stop[0].hooks[0].command, 'echo keep me');
    assert.equal(config.custom.keep, true);
    for (const event of EVENTS) {
      const handler = config.hooks[event].at(-1).hooks[0];
      assert.equal(handler.command, `"${relayPath}" codex ${profileId} ${event}`);
      assert.equal(handler.timeout, event === 'PermissionRequest' ? 86400 : 1);
      assert.equal(handler.async, event === 'PostToolUse' ? true : undefined);
    }
    const backupNames = (await fs.readdir(folder)).filter(name => name.includes('.xeni-backup-'));
    assert.equal(backupNames.length, 1);
    assert.match(backupNames[0], /^hooks\.json\.xeni-backup-\d{8}-\d{6}$/);
    assert.deepEqual(await fs.readFile(path.join(folder, backupNames[0])), original);
    assert.equal((await adapter.connect(options)).notes.includes(TRUST), true);
    assert.deepEqual(await fs.readFile(file), installedBytes, 'reconnect is byte-idempotent');
    assert.equal((await fs.readdir(folder)).filter(name => name.includes('.xeni-backup-')).length, 1);

    // A previously connected profile lacks PostToolUse and must be repaired and re-trusted.
    const migrationFolder = path.join(root, 'legacy profile');
    await fs.mkdir(migrationFolder);
    const migrationOptions = { ...options, folder: migrationFolder };
    const migrationFile = path.join(migrationFolder, 'hooks.json');
    const legacy = structuredClone(config);
    legacy.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: 'echo unrelated completion' }] }];
    const legacyBytes = JSON.stringify(legacy);
    await fs.writeFile(migrationFile, legacyBytes);
    assert.equal(await adapter.isConnected(migrationOptions), false, 'old event set needs repair');
    const repaired = await adapter.connect(migrationOptions);
    assert.equal(repaired.ok, true, repaired.error);
    assert.ok(repaired.notes.includes(adapter.TRUST_NOTE), 'repair reminds the user to re-trust');
    assert.equal(await adapter.isConnected(migrationOptions), true);
    const migratedBytes = await fs.readFile(migrationFile);
    const migrated = JSON.parse(migratedBytes);
    assert.equal(migrated.hooks.PostToolUse[0].hooks[0].command, 'echo unrelated completion');
    assert.equal(migrated.hooks.PostToolUse.at(-1).hooks[0].async, true);
    assert.equal(migrated.hooks.PostToolUse.at(-1).hooks[0].commandWindows,
      `cmd.exe /d /c call "${relayPath}" codex ${profileId} PostToolUse`);
    for (const event of EVENTS.filter(event => event !== 'PostToolUse')) {
      assert.deepEqual(migrated.hooks[event], legacy.hooks[event]);
    }
    const migrationBackups = (await fs.readdir(migrationFolder)).filter(name => name.includes('.xeni-backup-'));
    assert.equal(migrationBackups.length, 1);
    assert.equal(await fs.readFile(path.join(migrationFolder, migrationBackups[0]), 'utf8'), legacyBytes);
    assert.equal((await adapter.connect(migrationOptions)).ok, true);
    assert.deepEqual(await fs.readFile(migrationFile), migratedBytes, 'migration is byte-idempotent');

    await checkWindowsRunner(root, config, profileId);
    assert.equal((await adapter.disconnect(options)).ok, true);
    assert.deepEqual(await fs.readFile(file), original, 'disconnect restores original bytes');
    assert.equal(await adapter.isConnected(options), false);
    assert.equal((await adapter.disconnect(options)).ok, true);
    assert.equal(await fs.readFile(path.join(folder, 'config.toml'), 'utf8'), toml);

    for (const empty of ['{}', '{"hooks":{}}', '{"hooks":{"Stop":[]}}']) {
      await fs.writeFile(file, empty);
      assert.equal((await adapter.connect(options)).ok, true);
      assert.equal((await adapter.disconnect(options)).ok, true);
      assert.equal(await fs.readFile(file, 'utf8'), empty, 'empty hook declarations restore exactly');
    }
    await fs.writeFile(file, original);

    // Concurrent user edits and another profile must survive removal.
    assert.equal((await adapter.connect(options)).ok, true);
    const other = { ...options, profileId: 'codex-other' };
    assert.equal((await adapter.connect(other)).ok, true);
    let edited = JSON.parse(await fs.readFile(file, 'utf8'));
    edited.hooks.Stop.at(-2).hooks.push({ type: 'command', command: 'echo added later' });
    edited.custom.keep = 'edited';
    await fs.writeFile(file, JSON.stringify(edited));
    assert.equal((await adapter.disconnect(options)).ok, true);
    edited = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(edited.custom.keep, 'edited');
    assert.ok(edited.hooks.Stop.some(group => group.hooks.some(handler => handler.command === 'echo added later')));
    assert.equal(await adapter.isConnected(other), true);
    assert.equal(await adapter.isConnected(options), false);
    assert.ok((await fs.readdir(folder)).filter(name => name.includes('.xeni-backup-')).length <= 3);
    assert.equal((await adapter.disconnect(other)).ok, true);
    assert.deepEqual(await fs.readFile(path.join(folder, backupNames[0])), original,
      'the first pristine backup survives rotation');

    // An external save after the temporary file is prepared must not be overwritten.
    const external = '{"custom":"saved during install"}';
    const originalWrite = fs.writeFile;
    try {
      fs.writeFile = async (target, ...args) => {
        const result = await originalWrite(target, ...args);
        if (String(target).startsWith(`${file}.xeni-`) && String(target).endsWith('.tmp')) {
          await originalWrite(file, external);
        }
        return result;
      };
      const raced = await adapter.connect(options);
      assert.equal(raced.ok, false);
      assert.match(raced.error, /changed while Xeni was editing/);
      assert.equal(await fs.readFile(file, 'utf8'), external);
    } finally {
      fs.writeFile = originalWrite;
    }

    for (const invalid of ['{bad', '[]', '{"hooks":[]}', '{"hooks":{"Stop":{}}}', '{"hooks":{"Stop":[{}]}}']) {
      await fs.writeFile(file, invalid);
      const before = await fs.readdir(folder);
      assert.equal((await adapter.connect(options)).ok, false);
      assert.equal((await adapter.disconnect(options)).ok, false);
      assert.equal(await adapter.isConnected(options), false);
      assert.equal(await fs.readFile(file, 'utf8'), invalid);
      assert.deepEqual(await fs.readdir(folder), before, 'invalid file creates no backup or temporary file');
    }
    await fs.unlink(file);
    assert.equal((await adapter.connect(options)).ok, true);
    assert.equal((await adapter.disconnect(options)).ok, true);
    await fs.writeFile(file, '{}');
    for (const unsafe of ['C:\\bad"path\\XeniRelay.exe', 'relative.exe', 'C:\\$bad\\XeniRelay.exe']) {
      assert.equal((await adapter.connect({ ...options, relayPath: unsafe })).ok, false);
      assert.equal(await fs.readFile(file, 'utf8'), '{}');
    }
    await checkParsing();
    await checkScan(root);
    assert.ok(!(await fs.readdir(folder)).some(name => name.endsWith('.tmp')));
    console.log('PASS: install, backup rotation, reconnect, exact restore, unrelated edits, invalid JSON, discovery, parsing, permission responses.');
    console.log('NOTE: shell checks mirror the official hook launcher; no live Codex agent was launched.');
  } finally {
    // The only recursive deletion is the absolute directory mkdtemp returned.
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved).toLowerCase(), path.resolve(os.tmpdir()).toLowerCase());
    assert.ok(path.basename(resolved).startsWith('xeni-codex-selftest-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

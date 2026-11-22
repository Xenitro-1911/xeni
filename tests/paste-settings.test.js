const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { normalizePath, pathKey, validatePath, createPasteSettings, discover } = require('../src/main/pasteSettings');
const CODE = 'C:\\Apps\\Code.exe';
const TERM = 'C:\\Apps\\WindowsTerminal.exe';
function load(name, deps, extra = {}) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main', name), 'utf8'), {
    module, Buffer, __dirname: path.join(__dirname, '../src/main'), console,
    process: { platform: 'win32', pid: 1, env: {} }, setTimeout, clearTimeout, setInterval, clearInterval,
    require: (id) => Object.hasOwn(deps, id) ? deps[id] : require(id), ...extra,
  });
  return module.exports;
}
function diskFixture(files = [CODE, TERM]) {
  const known = new Map(files.map((file) => [pathKey(file), file]));
  return {
    realpathSync: { native: (value) => { if (!known.has(pathKey(value))) throw Error('missing'); return known.get(pathKey(value)); } },
    statSync: () => ({ isFile: () => true }), readdirSync: () => [],
  };
}
// settings.js sets an unusable settings.json aside through quarantine.js: the real module, on the same fake disk.
function withQuarantine(disk) {
  disk.existsSync = disk.existsSync || (() => false);
  disk.readdirSync = disk.readdirSync || (() => []);
  disk.rmSync = disk.rmSync || (() => {});
  return { './quarantine': load('quarantine.js', { fs: disk }) };
}
function storeFixture(saved = {}) {
  const values = { 'snippets.blockedPasteApps': [], 'snippets.pasteAnywhere': true, ...saved };
  return { values, read: (key) => values[key], write: (key, value) => { values[key] = value; return true; } };
}

test('paths normalize absolute local executable names, reject unsafe forms and resolve canonical files', () => {
  assert.equal(pathKey('c:/Apps/./folder/../CODE.EXE'), pathKey(CODE));
  assert.equal(pathKey('\\\\?\\C:\\Apps\\Code.exe'), pathKey(CODE));
  for (const value of [null, {}, 'Code.exe', 'C:Code.exe', '\\Apps\\Code.exe', '\\\\server\\share\\Code.exe',
    '\\\\?\\UNC\\server\\share\\Code.exe', '\\\\.\\C:\\Code.exe', 'https://example.com/Code.exe',
    'C:\\Apps\\Code.exe:stream', 'C:\\Apps\\Code.exe ', 'C:\\Apps.\\Code.exe', 'C:\\Apps\\Code.cmd', 'C:\\x\0.exe']) {
    assert.equal(normalizePath(value), null, String(value));
  }
  assert.equal(validatePath('c:/apps/code.EXE', diskFixture()).path, CODE);
  assert.equal(validatePath('C:\\missing.exe', diskFixture()).error, 'NOT_FOUND');
  assert.equal(validatePath(CODE, { ...diskFixture(), statSync: () => ({ isFile: () => false }) }).error, 'NOT_FILE');
  const network = { ...diskFixture(), realpathSync: { native: () => '\\\\server\\share\\Code.exe' } };
  assert.equal(validatePath(CODE, network).error, 'INVALID_PATH');
});

test('storage enforces max 20, exact full-path matching, duplicate rejection and uninstall-safe removal', () => {
  const files = Array.from({ length: 22 }, (_, i) => `C:\\Apps\\App${i}.exe`);
  const settings = storeFixture({ 'snippets.pasteAnywhere': true });
  const disk = diskFixture([...files, CODE, 'C:\\Elsewhere\\Code.exe']);
  const list = createPasteSettings({ settings, disk, env: {} });
  assert.equal(list.add(CODE).ok, true);
  assert.equal(list.isBlocked('c:/APPS/code.EXE'), true);
  assert.equal(list.isBlocked('C:\\Elsewhere\\Code.exe'), false);
  assert.equal(list.add('c:/apps/code.exe').error, 'DUPLICATE');
  list.list()[0].path = 'C:\\Elsewhere\\Code.exe';
  assert.equal(list.isBlocked(CODE), true);
  for (const file of files.slice(0, 19)) assert.equal(list.add(file).ok, true);
  assert.equal(list.add(files[19]).error, 'LIMIT');
  disk.realpathSync.native = () => { throw Error('uninstalled'); };
  assert.equal(list.isBlocked(CODE), false);
  assert.equal(list.remove(CODE.toLowerCase()).ok, true);
  assert.equal(settings.values['snippets.blockedPasteApps'].length, 19);
});

test('blocklist starts empty and only installed password managers are suggested, never seeded', () => {
  const paths = [
    'C:\\Local\\1Password\\app\\8\\1Password.exe',
    'C:\\Local\\Programs\\Bitwarden\\Bitwarden.exe',
    'C:\\Program Files\\KeePass Password Safe 2\\KeePass.exe',
    'C:\\Program Files\\KeePassXC\\KeePassXC.exe',
  ];
  const env = { LOCALAPPDATA: 'C:\\Local', ProgramFiles: 'C:\\Program Files' };
  const disk = diskFixture(paths);
  const settings = storeFixture();
  const list = createPasteSettings({ settings, disk, env });
  assert.equal(list.get().anywhere, true);
  assert.equal(list.list().length, 0);
  assert.equal(list.suggested().length, 4);
  assert.equal(discover(diskFixture([]), env).length, 0);
  list.add(paths[0]); assert.equal(list.suggested().length, 3);
  list.remove(paths[0]);
  assert.equal(createPasteSettings({ settings, disk, env }).list().length, 0);
  assert.equal(list.setAnywhere(false).ok, true); assert.equal(list.get().anywhere, false);
  assert.equal(list.setAnywhere('true').ok, false); assert.equal(list.get().anywhere, false);
});

test('native path query uses limited rights and closes process handles on success and failures', () => {
  for (const mode of ['ok', 'open', 'query', 'throw', 'pid-changed']) {
    let closes = 0, queries = 0;
    const native = {
      GetWindowThreadProcessId: (_hwnd, pid) => { pid[0] = mode === 'pid-changed' && queries ? 100 : 99; return 5; },
      OpenProcess: (rights, inherit, pid) => { assert.equal(rights, 0x1000); assert.equal(inherit, 0); assert.equal(pid, 99); return mode === 'open' ? null : 44n; },
      QueryFullProcessImageNameW: (_handle, flags, buffer, size) => {
        assert.equal(flags, 0); queries++;
        if (mode === 'throw') throw Error('native');
        buffer.write(CODE, 'utf16le'); size[0] = CODE.length; return mode === 'query' ? 0 : 1;
      },
      CloseHandle: (handle) => { assert.equal(handle, 44n); closes++; },
    };
    const reader = load('pasteSettings.js', { './sysdll': { systemDll: (name) => name },
      koffi: { pointer: (v) => v, out: (v) => v, inout: (v) => v, load: () => ({ func: (_abi, name) => native[name] }) } });
    assert.equal(reader.windowExecutable(10n, 99), mode === 'ok' ? CODE : null);
    assert.equal(closes, mode === 'open' ? 0 : 1);
  }
});

function inputFixture() {
  const state = { executable: CODE, anywhere: true, blocked: false, cls: 'Chrome_WidgetWin_1', enabled: true, visible: true,
    style: 1, modifiers: false, matches: true, foreground: true, focus: 10n, hwnd: 10n, root: 20n, sequence: 7, calls: [], block: false, logs: [],
    focusPid: 99, focusTid: 5, focusRoot: 20n, ownHwnd: null, elapsed: 0, waits: [] };
  const native = {
    GetAsyncKeyState: () => state.modifiers ? 0x8000 : 0,
    WindowFromPoint: () => state.hwnd, GetAncestor: (hwnd, flag) => {
      if (flag === 1 && hwnd === 31n) return 10n;
      if (flag === 2 && hwnd !== state.hwnd && hwnd !== state.root) return state.focusRoot;
      return state.root;
    },
    IsWindowEnabled: () => Number(state.enabled), IsWindowVisible: () => Number(state.visible),
    GetClassNameW: (_hwnd, buffer) => { buffer.write(state.cls, 'utf16le'); return state.cls.length; },
    GetWindowLongW: () => state.style, GetClipboardSequenceNumber: () => state.sequence,
    GetGUIThreadInfo: (_tid, info) => { info.writeBigUInt64LE(state.focus, 16); return 1; },
    GetCursorPos: (p) => { Object.assign(p, { x: 5, y: 5 }); return 1; },
    SendInput: (count, bytes) => { state.calls.push(Buffer.from(bytes)); return state.block ? 0 : count; },
  };
  const input = load('input.js', {
    electron: { BrowserWindow: { getAllWindows: () => state.ownHwnd ? [{ isDestroyed: () => false,
      getBounds: () => ({ x: 500, y: 500, width: 10, height: 10 }),
      getNativeWindowHandle: () => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(state.ownHwnd); return bytes; } }] : [] }, screen: { dipToScreenPoint: (p) => p,
      getAllDisplays: () => [{ bounds: { x: 0, y: 0, width: 1000, height: 1000 } }], dipToScreenRect: (_win, bounds) => bounds } },
    './sysdll': { systemDll: (name) => name }, './errors': { describeError: String },
    koffi: { sizeof: () => 8, struct: (v) => v, pointer: (v) => v, out: (v) => v, load: () => ({ func: (_abi, name) => native[name] }) },
    './focus': { windowIdentity: (hwnd) => ({ hwnd,
      pid: hwnd === state.focus && hwnd !== state.hwnd ? state.focusPid : state.crossPid && hwnd === 10n ? 100 : 99,
      tid: hwnd === state.focus && hwnd !== state.hwnd ? state.focusTid : 5, created: 1n }), matchesIdentity: () => state.matches,
      isForegroundWindow: () => state.foreground },
    './pasteSettings': { windowExecutable: () => state.executable, pathKey, isBlocked: () => state.blocked, get: () => ({ anywhere: state.anywhere }) },
  }, { setTimeout: (fn, delay) => { state.elapsed += delay; state.waits.push(delay); state.onDelay?.(delay); fn(); },
    Date: class extends Date { static now() { return state.elapsed; } },
    console: { ...console, log: (message) => state.logs.push(message) } });
  const point = { x: 50, y: 50 }, target = input.capturePasteTarget(point);
  return { input, state, point, target };
}
test('anywhere switch bypasses only unknown editable classes; blocklist and all other safeguards remain', async () => {
  const okay = inputFixture();
  assert.equal(await okay.input.pasteAtPoint(okay.point, okay.target, 7), true);
  const keys = okay.state.calls[1];
  assert.deepEqual([0, 1, 2, 3].map((i) => keys.readUInt16LE(i * 40 + 8)), [17, 86, 86, 17]); // No Enter.
  for (const [field, value] of [['anywhere', false], ['blocked', true], ['enabled', false], ['visible', false], ['modifiers', true],
    ['matches', false], ['foreground', false], ['focus', 30n], ['hwnd', 30n], ['root', 30n], ['sequence', 8],
    ['executable', 'C:\\Elsewhere\\Code.exe'], ['block', true], ['cls', '']]) {
    const f = inputFixture(); f.state[field] = value;
    assert.equal(await f.input.pasteAtPoint(f.point, f.target, 7), false, field);
  }
  for (const style of [0, 0x0800, 0x0020]) {
    const f = inputFixture(); f.state.cls = 'Edit'; f.state.style = style;
    assert.equal(f.input.validatePasteTarget(f.target, f.point), false, `native style ${style}`);
  }
  const nativeEdit = inputFixture(); nativeEdit.state.cls = 'Edit'; nativeEdit.state.anywhere = false;
  assert.equal(nativeEdit.input.validatePasteTarget(nativeEdit.target, nativeEdit.point), true);
  assert.equal(nativeEdit.input.validatePasteTarget(nativeEdit.target, { x: 51, y: 50 }), false);
});

test('blocklist overrides both modes and verified native edits; policy changes apply after capture', () => {
  const f = inputFixture();
  for (const anywhere of [true, false]) {
    f.state.anywhere = anywhere; f.state.cls = 'Edit'; f.state.blocked = true;
    const attempt = f.input.createPasteAttempt(f.target);
    assert.equal(f.input.validatePasteTarget(f.target, f.point, false, attempt), false);
    assert.equal(attempt.reason, 'BLOCKLIST');
  }
  f.state.blocked = false; f.state.cls = 'Chrome_WidgetWin_1';
  assert.equal(f.input.validatePasteTarget(f.target, f.point), false);
  f.state.anywhere = true;
  assert.equal(f.input.validatePasteTarget(f.target, f.point), true);
  f.state.executable = null;
  const unknown = f.input.createPasteAttempt(f.target);
  assert.equal(f.input.validatePasteTarget(f.target, f.point, false, unknown), false);
  assert.equal(unknown.reason, 'APP_UNREADABLE');
});

test('Chromium descendant focus and same-executable child PIDs work only in anywhere mode', () => {
  const f = inputFixture(); f.state.focus = 31n;
  assert.equal(f.input.validatePasteTarget(f.target, f.point, true), true);
  f.state.focus = 30n;
  assert.equal(f.input.validatePasteTarget(f.target, f.point, true), false);
  f.state.focus = 10n; f.state.crossPid = true;
  const multi = f.input.capturePasteTarget(f.point);
  assert.equal(multi.control.pid, 100); assert.equal(multi.root.pid, 99);
  assert.equal(f.input.validatePasteTarget(multi, f.point), true);
  f.state.anywhere = false;
  assert.equal(f.input.validatePasteTarget(multi, f.point), false);
});

test('post-click Chromium root focus is accepted with same root, process and thread', () => {
  for (const cls of ['Chrome_RenderWidgetHostHWND', 'Chrome_WidgetWin_1']) {
    const f = inputFixture(); f.state.cls = cls; f.state.focus = f.target.root.hwnd;
    assert.equal(f.input.validatePasteTarget(f.target, f.point, true), true);
    assert.equal(f.state.logs.length, 0);
  }
  const other = inputFixture(); other.state.cls = 'CustomControl'; other.state.focus = other.target.root.hwnd;
  const attempt = other.input.createPasteAttempt(other.target);
  assert.equal(other.input.validatePasteTarget(other.target, other.point, true, attempt), false);
  assert.equal(attempt.reason, 'FOCUS');
});

test('post-click focus rejects another process, another root, own window, missing focus or wrong thread', () => {
  for (const mode of ['process', 'root', 'own', 'none', 'thread', 'foreground']) {
    const f = inputFixture(); f.state.focus = 31n;
    if (mode === 'process') f.state.focusPid = 100;
    if (mode === 'root') f.state.focusRoot = 77n;
    if (mode === 'own') f.state.ownHwnd = 31n;
    if (mode === 'none') f.state.focus = 0n;
    if (mode === 'thread') { f.state.focus = f.target.root.hwnd; f.state.focusTid = 6; }
    if (mode === 'foreground') f.state.foreground = false;
    const attempt = f.input.createPasteAttempt(f.target);
    assert.equal(f.input.validatePasteTarget(f.target, f.point, true, attempt), false, mode);
    assert.equal(attempt.reason, 'FOCUS', mode);
  }
});

test('focus arriving after the click is accepted within 150 ms, without a stale refusal', async () => {
  const f = inputFixture(); f.state.focus = 0n;
  f.state.onDelay = () => { if (f.state.elapsed >= 45) f.state.focus = f.target.root.hwnd; };
  const attempt = f.input.createPasteAttempt(f.target);
  assert.equal(await f.input.pasteAtPoint(f.point, f.target, 7, attempt), true);
  assert.equal(attempt.reason, null);
  assert.equal(f.state.elapsed, 45);
  assert.ok(f.state.waits.every((delay) => delay === 15));
  assert.deepEqual(f.state.calls.map((bytes) => bytes.length / 40), [3, 4, 1]);
});

test('focus timeout is bounded and intervening safeguards stop polling immediately', async () => {
  const timeout = inputFixture(); timeout.state.focus = 0n;
  const attempt = timeout.input.createPasteAttempt(timeout.target);
  assert.equal(await timeout.input.pasteAtPoint(timeout.point, timeout.target, 7, attempt), false);
  assert.equal(timeout.state.elapsed, 150); assert.equal(attempt.reason, 'FOCUS');
  for (const [field, value, reason] of [['modifiers', true, 'MODIFIER'], ['blocked', true, 'BLOCKLIST'], ['sequence', 8, 'CLIPBOARD_CHANGED'], ['hwnd', 77n, 'TARGET_CHANGED']]) {
    const f = inputFixture(); f.state.focus = 0n; f.state.onDelay = () => { f.state[field] = value; };
    const probe = f.input.createPasteAttempt(f.target);
    assert.equal(await f.input.pasteAtPoint(f.point, f.target, 7, probe), false, field);
    assert.equal(probe.reason, reason, field); assert.equal(f.state.elapsed, 15, field);
    assert.ok(!f.state.calls.some((bytes) => bytes.length === 4 * 40));
  }
});

test('canonical blocklist matching resolves 8.3 executable aliases', () => {
  const disk = diskFixture(), real = disk.realpathSync.native;
  disk.realpathSync.native = (value) => /CODE~1/i.test(value) ? CODE : real(value);
  const list = createPasteSettings({ settings: storeFixture(), disk, env: {} });
  list.add(CODE);
  assert.equal(list.isBlocked('C:\\Apps\\CODE~1.EXE'), true);
});

test('temporary foreground ownership before the target click is not a target change', () => {
  const f = inputFixture(); f.state.foreground = false;
  assert.equal(f.input.validatePasteTarget(f.target, f.point, false), true);
  f.state.foreground = true;
  assert.equal(f.input.validatePasteTarget(f.target, f.point, true), true);
  assert.equal(f.state.logs.length, 0);
});

test('native input failures retain BLOCKED reason without sending paste keys', async () => {
  const f = inputFixture(); f.state.block = true;
  const attempt = f.input.createPasteAttempt(f.target);
  assert.equal(await f.input.pasteAtPoint(f.point, f.target, 7, attempt), false);
  assert.equal(attempt.reason, 'BLOCKED');
  assert.deepEqual(f.state.calls.map((bytes) => bytes.length / 40), [3, 1]);
  assert.equal(f.state.logs.length, 0);
});

test('strict fallback gives its single reason and preserves exact text/size limit', async () => {
  let written, body;
  const paste = load('paste.js', {
    electron: { clipboard: { writeText: async (text) => { written = text; } }, Notification: class {
      static isSupported() { return true; } constructor(options) { body = options.body; } once() {} show() {}
    }, dialog: {} },
    './input': { isPointInsideXeni: () => false, clipboardSequence: () => 7, validatePasteTarget: (_t, _p, _f, attempt) => { attempt.reason = 'NOT_TEXTBOX'; return false; } },
  });
  const point = { x: 50, y: 50, target: { executablePath: CODE } };
  assert.equal((await paste.deliverSnippetText('x'.repeat(10001), point)).ok, false);
  assert.equal(written, undefined);
  const text = 'first\tline\nlast line';
  assert.equal((await paste.deliverSnippetText(text, point)).method, 'clipboard');
  assert.equal(written, text); assert.match(body, /Code\.exe/); assert.match(body, /Settings > Snippets/);
  assert.match(body, /The snippet is copied: press Ctrl\+V\./);
});

test('blocklist toast names the blocked app and never suggests enabling paste anywhere', async () => {
  let body;
  const paste = load('paste.js', {
    electron: { clipboard: { writeText: async () => {} }, Notification: class {
      static isSupported() { return true; } constructor(options) { body = options.body; } once() {} show() {}
    }, dialog: {} },
    './input': { isPointInsideXeni: () => false, clipboardSequence: () => 7,
      validatePasteTarget: (_t, _p, _f, attempt) => { attempt.reason = 'BLOCKLIST'; attempt.blocked = true; return false; } },
  });
  await paste.deliverSnippetText('not logged', { x: 50, y: 50, target: { executablePath: CODE } });
  assert.match(body, /Paste blocked for Code\.exe\. Press Ctrl\+V yourself\./);
  assert.match(body, /it is on your never-paste list/);
  assert.match(body, /The snippet is copied: press Ctrl\+V\./);
  assert.doesNotMatch(body, /Settings|modifier|administrator/);
});

test('settings persists the bounded structured list privately and loads it on restart', () => {
  let saved = '{}', initialized = 0;
  const disk = { statSync: () => ({ size: Buffer.byteLength(saved) }), readFileSync: () => saved,
    writeFileSync: (_file, value) => { saved = value; }, renameSync() {} };
  const deps = { fs: disk, electron: { app: { getPath: () => 'C:\\Data' } }, './errors': { describeError: String },
    './pasteSettings': { init: () => initialized++ }, ...withQuarantine(disk) };
  const settings = load('settings.js', deps, { setTimeout: () => 1, clearTimeout() {} });
  settings.init(); assert.equal(initialized, 1);
  assert.equal(settings.write('snippets.blockedPasteApps', [{ path: CODE, name: 'Code.exe' }]), true);
  assert.equal(settings.write('snippets.blockedPasteApps', [{ path: CODE, name: 1 }]), false);
  assert.equal(settings.write('snippets.blockedPasteApps', Array.from({ length: 21 }, () => ({ path: CODE, name: 'Code.exe' }))), false);
  assert.equal(settings.set('snippets.blockedPasteApps', []).ok, false);
  settings.stop();
  assert.equal(JSON.parse(saved)['snippets.blockedPasteApps'][0].path, CODE);
  const restored = load('settings.js', deps, { setTimeout: () => 1, clearTimeout() {} });
  restored.init(); assert.equal(restored.read('snippets.blockedPasteApps')[0].path, CODE); restored.stop();
});

test('a corrupt settings.json is renamed to settings.json.bad-<time> before the defaults are used', () => {
  const renamed = [];
  const disk = { statSync: () => ({ size: 10 }), readFileSync: () => '{ not json', writeFileSync() {}, renameSync: (from, to) => renamed.push([from, to]) };
  const settings = load('settings.js', { fs: disk, electron: { app: { getPath: () => 'C:\Data' } }, './errors': { describeError: String },
    './pasteSettings': { init() {} }, ...withQuarantine(disk) }, { setTimeout: () => 1, clearTimeout() {} });
  settings.init();
  assert.equal(renamed.length, 1);
  assert.match(renamed[0][0], /settings[.]json$/);
  assert.match(renamed[0][1], /settings[.]json[.]bad-[0-9]{8}-[0-9]{6}$/);
  assert.equal(settings.read('mascot.skin'), 'classic');
  settings.stop();
});

test('uiScale accepts only 1 or 1.15, and a stored 1.5 becomes 1.15 (and is written back)', () => {
  for (const [stored, expected] of [[1.5, 1.15], [1.15, 1.15], [1, 1], [2, 1], ['1.15', 1]]) {
    let saved = JSON.stringify({ uiScale: stored });
    const disk = { statSync: () => ({ size: Buffer.byteLength(saved) }), readFileSync: () => saved,
      writeFileSync: (_file, value) => { saved = value; }, renameSync() {} };
    const settings = load('settings.js', { fs: disk, electron: { app: { getPath: () => 'C:\Data' } }, './errors': { describeError: String },
      './pasteSettings': { init() {} }, ...withQuarantine(disk) }, { setTimeout: () => 1, clearTimeout() {} });
    settings.init();
    assert.equal(settings.read('uiScale'), expected, String(stored));
    if (stored === 1.5) assert.equal(JSON.parse(saved).uiScale, 1.15);
    assert.equal(settings.write('uiScale', 1.5), false);
    assert.equal(settings.write('uiScale', 1.15), true);
    assert.equal(settings.write('uiScale', 1), true);
    settings.stop();
  }
});

test('migration immediately deletes old trusted data without converting or seeding it', () => {
  let saved = JSON.stringify({ 'snippets.pasteApps': [{ path: CODE, name: 'Code' }], 'snippets.pasteAppsSeeded': true,
    startWithWindows: true, 'mascot.skin': 'classic' });
  const disk = { statSync: () => ({ size: Buffer.byteLength(saved) }), readFileSync: () => saved,
    writeFileSync: (_file, value) => { saved = value; }, renameSync() {} };
  const settings = load('settings.js', { fs: disk, electron: { app: { getPath: () => 'C:\\Data' } },
    './errors': { describeError: String }, './pasteSettings': { init() {} }, ...withQuarantine(disk) }, { setTimeout: () => 1, clearTimeout() {} });
  settings.init();
  const migrated = JSON.parse(saved);
  assert.equal(Object.hasOwn(migrated, 'snippets.pasteApps'), false);
  assert.equal(Object.hasOwn(migrated, 'snippets.pasteAppsSeeded'), false);
  assert.equal(migrated['snippets.pasteAnywhere'], true);
  assert.equal(migrated['snippets.blockedPasteApps'].length, 0);
  assert.equal(migrated.startWithWindows, true);
  assert.equal(settings.write('snippets.pasteApps', []), false);
  settings.stop();
});

test('paste settings IPC checks sender, frame, arity and types; picker validates selection after cancellation', async () => {
  const handlers = new Map();
  let pickerOptions, parent;
  const win = { isDestroyed: () => false };
  const sender = { mainFrame: {}, getURL: () => require('node:url').pathToFileURL(path.join(__dirname, '../src/renderer/index.html')).href };
  const event = { sender, senderFrame: sender.mainFrame };
  let selection = { canceled: true };
  const service = load('pasteSettings.js', {
    fs: diskFixture(),
    electron: { BrowserWindow: { fromWebContents: (wc) => wc === sender ? win : null },
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
      dialog: { showOpenDialog: async (owner, options) => { parent = owner; pickerOptions = options; return selection; } } },
  });
  service.init(storeFixture({ 'snippets.pasteAnywhere': true }));
  const invoke = (name, ev = event, ...args) => handlers.get(`xeni:snippets:${name}`)(ev, ...args);
  assert.equal(invoke('getPasteSettings').blocked.length, 0);
  assert.equal(invoke('getPasteSettings').anywhere, true);
  assert.equal(invoke('setPasteAnywhere', event, false).ok, true);
  assert.equal(invoke('getPasteSettings').anywhere, false);
  assert.equal(invoke('setPasteAnywhere', event, 'true').ok, false);
  assert.equal(handlers.has('xeni:snippets:getPasteApps'), false);
  assert.equal(invoke('addBlockedApp', event, CODE).ok, true);
  assert.equal(invoke('getPasteSettings').blocked.length, 1);
  assert.equal(invoke('addBlockedApp', event, {}).error, 'INVALID_REQUEST');
  assert.equal(invoke('getPasteSettings', event, 'extra').error, 'INVALID_REQUEST');
  assert.equal(invoke('getPasteSettings', { sender: {}, senderFrame: {} }).error, 'INVALID_REQUEST');
  assert.equal(invoke('getPasteSettings', { sender, senderFrame: {} }).error, 'INVALID_REQUEST');
  assert.equal((await invoke('pickAndAddBlockedApp')).error, 'CANCELLED');
  assert.equal(parent, win); assert.equal(pickerOptions.filters[0].extensions[0], 'exe');
  selection = { canceled: false, filePaths: ['C:\\NotAnApp.txt'] };
  assert.equal((await invoke('pickAndAddBlockedApp')).error, 'INVALID_PATH');
  selection = { canceled: false, filePaths: [TERM] };
  assert.equal((await invoke('pickAndAddBlockedApp')).ok, true);
  assert.equal(invoke('getPasteSettings').blocked.length, 2);
});

test('preload exposes the six new narrow methods and removes the old paste-app methods', async () => {
  let snippets;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload/index.js'), 'utf8'), {
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { snippets = value.snippets; } },
      ipcRenderer: { on() {}, invoke: async (...args) => args }, webUtils: {} }),
  });
  for (const name of ['getPasteApps', 'pickAndAddPasteApp', 'addPasteApp', 'removePasteApp', 'getSuggestedPasteApps']) assert.equal(snippets[name], undefined);
  for (const name of ['getPasteSettings', 'setPasteAnywhere', 'pickAndAddBlockedApp', 'addBlockedApp', 'removeBlockedApp', 'getSuggestedBlockedApps']) {
    assert.equal(typeof snippets[name], 'function');
  }
  assert.equal((await snippets.setPasteAnywhere(false))[1], false);
  assert.equal((await snippets.setPasteAnywhere('false'))[1], null);
  assert.equal((await snippets.addBlockedApp(CODE))[1], CODE);
  assert.equal((await snippets.addBlockedApp({ path: CODE }))[1], null);
});

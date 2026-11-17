const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createOwnSessionFilter } = require('../src/main/media-session-filter');
const appId = 'com.xenitro.xeni';

test('own media filtering uses exact app identity/path or an explicit PID, never page title or generic Electron', () => {
  const filter = createOwnSessionFilter({ appId, executablePath: String.raw`C:\Apps\Xeni\Xeni.exe`, executableName: 'Xeni.exe', pid: 123 });
  for (const app of [appId, appId.toUpperCase(), `${appId}!App`, 'Xeni.exe', 'c:/apps/xeni/xeni.exe']) assert.equal(filter.own({ app }), true, app);
  assert.equal(filter.own({ pid: 123, app: 'unknown' }), true);
  for (const app of ['electron.exe', 'Spotify.exe', 'chrome.exe', 'com.xenitro.xeni.other', 'other-Xeni.exe']) {
    assert.equal(filter.own({ app, pid: 456, title: 'Xeni Spotify Player' }), false, app);
  }
  const result = filter.filter({ sessions: [appId, 'chrome.exe', 'Xeni.exe'], session: { app: appId, title: 'Hidden player' } });
  assert.deepEqual(result.sessions, ['chrome.exe']); assert.equal(result.session, null);
});

test('media.js publishes no Xeni media to either local UI consumer and blocks commands to the filtered session', () => {
  const filename = path.resolve(__dirname, '../src/main/media.js'), sourceRequire = createRequire(filename);
  const module = { exports: {} }, timers = new Map(); let seq = 0;
  const context = vm.createContext({ module, Buffer, console,
    process: { pid: 123, execPath: String.raw`C:\Apps\Xeni\Xeni.exe` },
    setTimeout: fn => { timers.set(++seq, fn); return seq; }, clearTimeout: id => timers.delete(id),
    require: name => name === 'electron' ? { app: {} } : sourceRequire(name) });
  // Exercise actual sanitization/publishing without launching the native helper.
  vm.runInContext(fs.readFileSync(filename, 'utf8') + '\nmodule.exports.testState = onHelperState; module.exports.testChild = value => { child = value; };', context);
  const media = module.exports, writes = [];
  media.testChild({ stdin: { write: value => writes.push(value) } });
  media.testState({ sessions: [appId], session: { app: appId, title: 'Xeni Spotify Player', status: 'playing' } });
  assert.equal(media.stateForRenderer().active, false); assert.equal(media.stateForRenderer().title, null);
  assert.equal(media.command('pause'), false); assert.equal(writes.length, 0);
  media.testState({ sessions: ['chrome.exe'], session: { app: 'chrome.exe', title: 'Xeni Spotify Player', artist: 'Browser song', status: 'playing', controls: { pause: true }, end: 100 } });
  assert.equal(media.stateForRenderer().active, true); assert.equal(media.stateForRenderer().sourceApp, 'chrome.exe');
  assert.equal(media.command('pause'), true); assert.equal(writes.length, 1);
  timers.clear();
});

test('pre-ready Chromium feature flags preserve existing switches and set Xeni app identity', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/main/index.js'), 'utf8');
  const start = source.indexOf("{\n  const existing = app.commandLine") >= 0 ? source.indexOf("{\n  const existing = app.commandLine") : source.indexOf("{\r\n  const existing = app.commandLine");
  assert(start >= 0);
  const end = source.indexOf('\n}', start) + 2;
  let features, identity;
  vm.runInNewContext(source.slice(start, end), { process: { platform: 'win32' }, media: { OWN_APP_ID: appId }, app: {
    commandLine: { getSwitchValue: () => 'ExistingFeature,MediaSessionService', appendSwitch: (key, value) => { assert.equal(key, 'disable-features'); features = value.split(','); } },
    setAppUserModelId: value => { identity = value; },
  } });
  assert.deepEqual([...new Set(features)].sort(), ['CalculateNativeWinOcclusion', 'ExistingFeature', 'HardwareMediaKeyHandling', 'MediaSessionService'].sort());
  assert.equal(features.length, 4); assert.equal(identity, appId);
});

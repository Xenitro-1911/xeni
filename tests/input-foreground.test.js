// Plain Node: no Electron launch, native DLL loading, or real input injection.
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fixture(options = {}) {
  const own = Buffer.alloc(8); own.writeBigUInt64LE(42n);
  const state = { foreground: 99n, destroyed: false, visible: true, focusable: true,
    pid: 123, modifier: false, calls: [], sets: 0, inputs: 0, ...options };
  const window = {
    isDestroyed: () => state.destroyed, isVisible: () => state.visible,
    isFocusable: () => state.focusable, getNativeWindowHandle: () => own,
    getBounds: () => ({ x: 100, y: 0, width: 596, height: 192 }),
  };
  const native = {
    GetAsyncKeyState: () => state.modifier ? 0x8000 : 0,
    GetForegroundWindow: () => state.foreground,
    GetCurrentThreadId: () => 7,
    GetWindowThreadProcessId: (hwnd, pid) => { pid[0] = hwnd === 42n ? state.pid : 456; return hwnd === 42n ? 7 : 8; },
    SetForegroundWindow: (hwnd) => {
      assert.equal(hwnd, 42n, 'Only Xeni can be brought forward');
      state.calls.push(['set', hwnd]);
      state.sets++;
      if (state.throwSet === state.sets) throw Error('native set failed');
      if (state.sets >= (state.succeedOn || 1)) state.foreground = hwnd;
      return state.foreground === hwnd ? 1 : 0;
    },
    AttachThreadInput: (from, to, attach) => {
      state.calls.push(['attach', from, to, attach]);
      if (attach && state.throwAttach) throw Error('attach failed');
      if (!attach && state.throwDetach) throw Error('detach failed');
      return attach && state.refuseAttach ? 0 : 1;
    },
    SendInput: (count, data, size) => {
      assert.equal(size, 40);
      assert.equal(data.length, count * size);
      const keys = Array.from({ length: count }, (_, i) => {
        assert.equal(data.readUInt32LE(i * size), 1, 'Keyboard input only');
        return [data.readUInt16LE(i * size + 8), data.readUInt32LE(i * size + 12)];
      });
      state.calls.push(['input', keys]);
      state.inputs++;
      if (state.throwInput && state.inputs === 1) throw Error('input failed');
      return state.inputs === 1 && state.inputResult !== undefined ? state.inputResult : count;
    },
  };
  const koffi = { sizeof: () => 8, struct: s => s, out: s => s, pointer: s => s,
    load: () => ({ func: (_, name) => native[name] || (() => 0) }) };
  const dependencies = { koffi, electron: { BrowserWindow: { getAllWindows: () => [window] } },
    './sysdll': { systemDll: name => name }, './errors': { describeError: String } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/main/input.js'), 'utf8'), {
    module, Buffer, process: { platform: 'win32', pid: 123 }, console,
    require: id => id in dependencies ? dependencies[id] : require(id),
    setTimeout: (resolve, ms) => {
      state.calls.push(['wait', ms]);
      if (state.afterWait) state.afterWait();
      if (state.holdWait) state.resolve = resolve;
      else resolve();
    }, setInterval, clearInterval,
  });
  return { own, state, window, api: module.exports,
    run: (handle = own) => module.exports.bringOwnWindowToForeground(handle) };
}

async function main() {
  const immediate = fixture();
  assert.equal((await immediate.run()).ok, true);
  assert.deepEqual(immediate.state.calls, [['input', [[18, 0], [18, 2]]], ['set', 42n]]);
  const already = fixture({ foreground: 42n });
  const ready = await already.run();
  assert.equal(ready.ok, true);
  assert.equal(ready.reason, '', 'The helper always returns a string reason');
  assert.deepEqual(already.state.calls, []);

  const retry = fixture({ succeedOn: 2 });
  assert.equal((await retry.run()).ok, true);
  assert.deepEqual(retry.state.calls.slice(2), [['wait', 50], ['set', 42n]]);
  const attached = fixture({ succeedOn: 3 });
  assert.equal((await attached.run()).ok, true);
  assert.deepEqual(attached.state.calls.slice(-3), [['attach', 7, 8, 1], ['set', 42n], ['attach', 7, 8, 0]]);

  for (const [options, reason] of [
    [{ succeedOn: Infinity }, 'FOREGROUND_REFUSED'],
    [{ succeedOn: 3, throwSet: 3 }, 'NATIVE_ERROR'],
    [{ succeedOn: 3, throwAttach: true }, 'NATIVE_ERROR'],
    [{ succeedOn: 3, refuseAttach: true }, 'ATTACH_FAILED'],
    [{ succeedOn: 3, throwDetach: true }, 'DETACH_FAILED'],
  ]) {
    const f = fixture(options);
    assert.equal((await f.run()).reason, reason);
    assert(f.state.calls.some(c => c[0] === 'attach' && c[3] === 0), 'Always detach after an attachment attempt, including errors');
    assert.equal(f.state.calls.filter(c => c[0] === 'wait').length, 1, 'No await while attached');
  }

  for (const options of [{ destroyed: true }, { visible: false }, { focusable: false }, { pid: 999 }]) {
    const f = fixture(options);
    assert.equal((await f.run()).reason, 'NOT_XENI_WINDOW');
    assert.deepEqual(f.state.calls, []);
  }
  const external = fixture();
  const other = Buffer.alloc(8); other.writeBigUInt64LE(99n);
  for (const handle of [other, 99n, null, Buffer.alloc(1)]) {
    assert.equal((await external.run(handle)).reason, 'NOT_XENI_WINDOW');
  }
  assert.deepEqual(external.state.calls, []);

  const held = fixture({ modifier: true });
  assert.equal((await held.run()).reason, 'MODIFIER_HELD');
  assert.deepEqual(held.state.calls, []);
  const cancelled = fixture({ succeedOn: 2 });
  cancelled.state.afterWait = () => { cancelled.state.focusable = false; };
  assert.equal((await cancelled.run()).reason, 'WINDOW_CHANGED');
  assert.equal(cancelled.state.sets, 1);
  const lateModifier = fixture({ succeedOn: 2 });
  lateModifier.state.afterWait = () => { lateModifier.state.modifier = true; };
  assert.equal((await lateModifier.run()).reason, 'MODIFIER_HELD');
  assert.equal(lateModifier.state.sets, 1);

  for (const options of [{ inputResult: 0 }, { inputResult: 1 }, { throwInput: true }]) {
    const f = fixture(options);
    assert.equal((await f.run()).reason, 'INPUT_BLOCKED');
    assert.equal(f.state.sets, 0);
    if (options.inputResult !== 0) assert.deepEqual(f.state.calls[1], ['input', [[18, 2]]], 'Release a possibly inserted Alt on partial input/error');
  }
  const busy = fixture({ succeedOn: 2, holdWait: true });
  const pending = busy.run();
  assert.equal((await busy.run()).reason, 'BUSY');
  busy.state.resolve();
  assert.equal((await pending).ok, true);

  const hit = fixture();
  const point = { x: 150, y: 10 };
  assert.equal(hit.api.isPointInsideXeni(point), true);
  hit.state.visible = false;
  assert.equal(hit.api.isPointInsideXeni(point), false, 'Hidden windows cannot block drops');
  delete hit.window.isVisible;
  assert.equal(hit.api.isPointInsideXeni(point), true, 'Legacy window mocks need not implement visibility');
  hit.window.webContents = { getLastWebPreferences: () => ({ preload: 'C:\\Xeni\\src\\main\\spotify\\localPlayer.js' }) };
  assert.equal(hit.api.isPointInsideXeni(point), false, 'The SDK window is excluded even without isVisible');
  delete hit.window.webContents;
  let expanded = false, calls = 0;
  hit.api.setOwnWindowHitTest(hit.window, p => {
    calls++;
    // Stand-in for index.js's authoritative overVisibleShape callback, including
    // its changing panel state. All input paths share this same registered test.
    return expanded ? p.x >= 112 && p.x < 684 && p.y < 176
      : p.x >= 200 && p.x < 596 && p.y < 44;
  });
  assert.equal(hit.api.isPointInsideXeni(point), false, 'Transparent side padding permits the external target');
  assert.equal(hit.api.isPointInsideXeni({ x: 398, y: 80 }), false, 'Below a collapsed pill is transparent');
  assert.equal(hit.api.isPointInsideXeni({ x: 398, y: 20 }), true, 'The visible pill stays protected');
  expanded = true;
  assert.equal(hit.api.isPointInsideXeni({ x: 398, y: 80 }), true, 'The open panel stays protected');
  assert.equal(hit.api.isPointInsideXeni({ x: 398, y: 185 }), false, 'Bottom overshoot padding is transparent');
  const previousCalls = calls;
  assert.equal(hit.api.isPointInsideXeni({ x: 1, y: 1 }), false);
  assert.equal(calls, previousCalls, 'Points outside the window never enter its shape callback');
  hit.api.setOwnWindowHitTest(hit.window, () => { throw Error('layout unavailable'); });
  assert.equal(hit.api.isPointInsideXeni(point), true, 'Unknown shape fails closed for external input');
  assert.equal(hit.api.isPointInsideXeni(point, false), false, 'Unknown shape cannot authorize prompt input');
  console.log('input foreground: own-window validation, Alt-only handoff, 50ms retry, safe detach, failure reasons and cancellation passed');
}

main().catch(err => { console.error(err); process.exitCode = 1; });

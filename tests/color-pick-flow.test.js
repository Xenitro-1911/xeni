'use strict';

// Plain Node; mock Electron and clocks. Never captures the desktop or launches a window.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const source = fs.readFileSync(path.join(__dirname, '../src/main/colors/color-pick-flow.js'), 'utf8');
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const plain = value => JSON.parse(JSON.stringify(value));

function fixture(options = {}) {
  const events = [], windows = [], timers = [], messages = [];
  const ipcMain = new EventEmitter(), screen = new EventEmitter(), powerMonitor = new EventEmitter();
  const display = { id: 42, scaleFactor: 1.5, size: { width: 200, height: 100 }, bounds: { x: -1200, y: 100, width: 200, height: 100 } };
  const pixels = Buffer.alloc(300 * 150 * 4, 255);
  pixels.set([0xEF, 0xCD, 0xAB, 255], (3 * 300 + 1) * 4);
  const image = { isEmpty: () => false, getSize: () => ({ width: 300, height: 150 }),
    toBitmap: () => pixels, toPNG: () => Buffer.from('lossless screenshot') };
  screen.getCursorScreenPoint = () => ({ x: -1190, y: 110 });
  screen.getDisplayNearestPoint = () => display;
  class Window extends EventEmitter {
    constructor(config) {
      super(); this.config = config; this.dead = false; windows.push(this);
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { mainFrame: {}, setWindowOpenHandler: fn => { this.openHandler = fn; },
        setZoomFactor: () => {}, focus: () => {}, send: (channel, payload) => messages.push({ channel, payload }) });
    }
    isDestroyed() { return this.dead; }
    setAlwaysOnTop() {}
    setBounds(bounds) { this.bounds = bounds; }
    getNativeWindowHandle() { return Buffer.from([1]); }
    show() { events.push('overlay-show'); }
    focus() { this.emit('focus'); }
    setIgnoreMouseEvents(value) { if (value) events.push('quiet'); }
    hide() { events.push('overlay-hide'); }
    destroy() { events.push('destroy'); if (!options.stallDestroy || events.filter(e => e === 'destroy').length > 1) { this.dead = true; this.emit('closed'); } }
    loadFile() { return options.loadFail ? Promise.reject(Error('load')) : Promise.resolve(); }
  }
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, Buffer, __dirname: path.join(__dirname, '../src/main/colors'),
    console: { warn: () => {} },
    setTimeout: (fn, delay) => { const timer = { fn, delay, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearTimeout: timer => { if (timer) timer.cleared = true; },
    require: name => {
      if (name === 'path') return path;
      if (name === '../errors') return { describeError: error => error.message };
      if (name === 'electron') return { BrowserWindow: Window, ipcMain, screen, powerMonitor,
        desktopCapturer: { getSources: async request => {
          assert.deepEqual(plain(request.thumbnailSize), { width: 300, height: 150 });
          events.push('capture');
          if (options.capture) return options.capture(image);
          return [{ display_id: '99', thumbnail: { isEmpty: () => { throw Error('wrong monitor'); } } }, { display_id: '42', thumbnail: image }];
        } } };
      throw Error(name);
    },
  });
  const deps = { hideWindow: () => { events.push('hide-Xeni'); if (options.hideFail) throw Error('hide'); },
    show: () => events.push('show-Xeni'), focus: () => ({ rememberForeground: () => events.push('remember'),
      restoreForeground: () => events.push('restore'), forgetForeground: () => events.push('forget') }) };
  const fire = delay => {
    for (const timer of timers.filter(timer => timer.delay === delay && !timer.cleared)) { timer.cleared = true; timer.fn(); }
  };
  const send = (name, value, spoof = false) => {
    const window = windows.at(-1);
    const event = { sender: window.webContents, senderFrame: spoof ? {} : window.webContents.mainFrame };
    if (value === undefined) ipcMain.emit('xeni:colorpick-' + name, event);
    else ipcMain.emit('xeni:colorpick-' + name, event, value);
  };
  async function open(mode = 'single') {
    const result = module.exports.start(mode, deps);
    await flush();
    assert.equal(windows.length, 0, 'hide settles before any capture or overlay');
    fire(150); await flush();
    const window = windows.at(-1);
    window.webContents.emit('did-finish-load');
    assert.ok(!events.includes('overlay-show'), 'decoding handshake gates showing');
    send('ready');
    return { result, window };
  }
  return { start: mode => module.exports.start(mode, deps), open, fire, send, events, windows, messages, ipcMain, screen, powerMonitor };
}

async function overlayTest() {
  const listeners = new Map(), frames = [], calls = [], samples = [];
  let decode;
  const pixels = { drawImage: (...args) => calls.push(['draw', args]), getImageData: (x, y) => {
    samples.push([x, y]); return { data: new Uint8ClampedArray([0xAB, 0xCD, 0xEF, 255]) };
  } };
  const glass = Object.fromEntries(['fillRect', 'drawImage', 'beginPath', 'moveTo', 'lineTo', 'stroke', 'strokeRect'].map(name => [name, () => {}]));
  const elements = Object.fromEntries(['shot', 'loupe', 'zoom', 'hex', 'strip', 'swatches', 'hint'].map(name => [name, {
    style: {}, hidden: true, offsetWidth: 146, offsetHeight: 180,
    getContext: (type, options) => { assert.equal(type, '2d'); assert.equal(options.colorSpace, 'srgb'); return name === 'shot' ? pixels : glass; },
    replaceChildren: (...children) => { elements[name].children = children; },
    animate: () => { calls.push(['shake']); return { cancel() {} }; },
  }]));
  const window = { xeniColorPick: Object.fromEntries(['ready', 'pick', 'finish', 'cancel'].map(name => [name, (...args) => calls.push([name, ...args])])),
    addEventListener: (name, callback) => listeners.set(name, callback) };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/renderer/colorpick/overlay.js'), 'utf8'), {
    window, document: { getElementById: name => elements[name], createElement: () => ({ style: {} }) },
    innerWidth: 320, innerHeight: 200, Blob, Uint8ClampedArray,
    createImageBitmap: (_blob, options) => { assert.equal(options.colorSpaceConversion, 'none'); return new Promise(resolve => { decode = resolve; }); },
    requestAnimationFrame: callback => { frames.push(callback); return frames.length; }, cancelAnimationFrame: () => {},
  });
  const message = data => listeners.get('message')({ source: window, data });
  const pending = message({ type: 'xeni:colorpick-image', payload: { png: Buffer.from('png'), width: 480, height: 300,
    mode: 'palette', scaleFactor: 1.5, cursor: { x: 319, y: 199 } } });
  assert.equal(calls.filter(call => call[0] === 'ready').length, 0);
  decode({ width: 480, height: 300, close: () => calls.push(['close-bitmap']) });
  await pending;
  assert.equal(elements.shot.width, 480); assert.equal(elements.shot.height, 300);
  assert.equal(calls.filter(call => call[0] === 'ready').length, 1);
  assert.deepEqual(calls.find(call => call[0] === 'draw')[1].slice(1), [0, 0], 'screenshot drawn 1:1');
  assert.equal(elements.hex.textContent, '#ABCDEF');
  assert.equal(elements.loupe.style.transform, 'translate(149px, 8px)', 'loupe flips at bottom/right edges');
  listeners.get('pointermove')({ clientX: 1.9, clientY: 2.1 });
  listeners.get('pointermove')({ clientX: 1.9, clientY: 2.1 });
  assert.equal(frames.length, 1, 'pointer events coalesce into one animation frame');
  frames[0](); assert.deepEqual(samples.at(-1), [2, 3]);
  listeners.get('pointerup')({ button: 0, clientX: 1.9, clientY: 2.1 });
  assert.deepEqual(plain(calls.find(call => call[0] === 'pick')[1]), { x: 1.9, y: 2.1 });
  message({ type: 'xeni:colorpick-picked', hexes: ['#ABCDEF', '#123456'] });
  assert.equal(elements.swatches.children.length, 2);
  message({ type: 'xeni:colorpick-limit' }); assert.ok(calls.some(call => call[0] === 'shake'));
  listeners.get('pointerdown')({ button: 2, preventDefault() {} });
  assert.equal(calls.filter(call => call[0] === 'finish').length, 0, 'right-down never ends the session');
  listeners.get('pointerup')({ button: 2, preventDefault() {} });
  listeners.get('contextmenu')({ preventDefault() {} });
  assert.equal(calls.filter(call => call[0] === 'finish').length, 1, 'right release/contextmenu ends once');
  listeners.get('unload')(); assert.equal(elements.shot.width, 0);

  let exposed;
  const ipcRenderer = new EventEmitter(); ipcRenderer.send = (...args) => calls.push(args);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/preload/colorpick-overlay.js'), 'utf8'), {
    require: name => { assert.equal(name, 'electron'); return { ipcRenderer,
      contextBridge: { exposeInMainWorld: (_name, api) => { exposed = api; } } }; },
    window: { postMessage() {} },
  });
  assert.deepEqual(Object.keys(exposed).sort(), ['cancel', 'finish', 'pick', 'ready']);
  const before = calls.length; exposed.pick({ x: NaN, y: 1 }); assert.equal(calls.length, before);
}

async function main() {
  const f = fixture();
  const { result, window } = await f.open();
  assert.deepEqual(plain(window.bounds), { x: -1200, y: 100, width: 200, height: 100 });
  assert.equal(window.config.webPreferences.sandbox, true);
  assert.equal(window.config.webPreferences.devTools, false);
  assert.equal(window.openHandler().action, 'deny');
  f.send('pick', { x: 1, y: 2 }, true);
  f.send('pick', { x: -1, y: 2 });
  assert.ok(!f.events.includes('show-Xeni'), 'spoofed sender and out-of-bounds picks are ignored');
  assert.deepEqual(plain(await f.start('single')), [], 'one active picker');
  f.send('pick', { x: 1, y: 2 });
  assert.deepEqual(plain(await result), ['#ABCDEF'], 'DIP coordinates sample physical BGRA pixels');
  assert.deepEqual(f.events.slice(-4), ['quiet', 'overlay-hide', 'show-Xeni', 'restore']);
  assert.equal(window.dead, false, 'never destroy inside input IPC');
  assert.equal(f.ipcMain.listenerCount('xeni:colorpick-pick'), 0);
  assert.equal(f.screen.listenerCount('display-metrics-changed'), 0);
  assert.equal(f.powerMonitor.listenerCount('suspend'), 0);
  f.fire(0); assert.equal(window.dead, true);
  f.fire(300); assert.equal(f.events.filter(e => e === 'show-Xeni').length, 1);

  const palette = fixture({ stallDestroy: true });
  const p = await palette.open('palette');
  for (let i = 0; i < 25; i++) palette.send('pick', { x: 1, y: 2 });
  assert.equal(palette.messages.filter(m => m.channel.endsWith('picked')).length, 24);
  assert.equal(palette.messages.filter(m => m.channel.endsWith('limit')).length, 1);
  palette.send('finish');
  assert.equal((await p.result).length, 24);
  palette.fire(0); assert.equal(p.window.dead, false);
  palette.fire(300); assert.equal(p.window.dead, true, 'safety net retries deferred destruction');

  for (const name of ['finish', 'cancel']) {
    const cancel = fixture(); const opened = await cancel.open();
    cancel.send(name); assert.deepEqual(plain(await opened.result), []);
  }
  const escape = fixture(); const e = await escape.open('palette');
  escape.send('pick', { x: 1, y: 2 });
  e.window.webContents.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
  assert.deepEqual(plain(await e.result), ['#ABCDEF']);
  const blur = fixture(); const b = await blur.open(); b.window.emit('blur');
  assert.deepEqual(plain(await b.result), []);
  const display = fixture(); const d = await display.open(); display.screen.emit('display-removed');
  assert.deepEqual(plain(await d.result), []);
  const crash = fixture(); const c = await crash.open(); c.window.webContents.emit('render-process-gone');
  assert.deepEqual(plain(await c.result), []);

  let lateCapture;
  const stalled = fixture({ capture: () => new Promise(resolve => { lateCapture = resolve; }) });
  const stalledResult = stalled.start('single'); await flush(); stalled.fire(150); await flush();
  stalled.fire(5000); assert.deepEqual(plain(await stalledResult), []);
  lateCapture([]); await flush(); assert.equal(stalled.windows.length, 0);
  assert.equal(stalled.events.filter(e => e === 'show-Xeni').length, 1);
  for (const options of [{ hideFail: true }, { capture: async () => { throw Error('capture'); } }, { capture: async () => [] }, { loadFail: true }]) {
    const fail = fixture(options); const promise = fail.start('single'); await flush(); fail.fire(150); await flush();
    assert.deepEqual(plain(await promise), []);
    assert.ok(fail.events.includes('show-Xeni'));
  }
  const loadStall = fixture(); const loadResult = loadStall.start('single'); await flush(); loadStall.fire(150); await flush();
  loadStall.fire(5000); assert.deepEqual(plain(await loadResult), []);
  await overlayTest();
  console.log('PASS: colour picker native-resolution display matching, DIP sampling, decoded-image handshake, sender guards, modes/cap, exit order, safety net, watchdogs and failures.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });

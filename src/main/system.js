// System glance (F8): download and upload speed, CPU usage and RAM use, sampled here in the main
// process and pushed to the renderer once a second, only while it shows them (the notch line in
// the notch, or the System view in island 2: the renderer says so with setWanted) and the screen
// is neither locked nor the system suspended (setPaused). Otherwise nothing runs.
//
//   network  per-adapter byte counters from netstats.js; the speed is the change since the last
//            sample over the time between them. Each adapter is compared only with itself: one
//            that just appeared (Wi-Fi to Ethernet, a VPN) starts counting from the next sample,
//            and a counter that went back (an adapter reset) or jumped impossibly far counts 0,
//            so switching adapters never gives a negative or a huge spike
//   CPU      total usage % across all cores, from the change in os.cpus() times
//   RAM      os.totalmem() and os.freemem()
//
// One interval while sampling. Every (re)start takes a fresh baseline, so the first sample after
// docking, sleep or a lock covers only the second since then: no spike. A sample far later than
// expected (a stalled or sleeping process) starts over the same way instead of averaging.
// Nothing is saved; the 60-second history lives in the renderer.

const os = require('os');
const { performance } = require('perf_hooks');
const netstats = require('./netstats');

const SAMPLE_MS = 1000;
const MAX_GAP_MS = 5000; // a sample this long after the last starts over
const MAX_BYTES_PER_SECOND = 12.5e9; // 100 Gbit/s: anything faster is a counter glitch (0)
const MAX_SPEED = 1e12; // the most ever sent to the renderer

let send = () => {};
let wanted = false; // the renderer shows the values
let paused = false; // locked or suspended
let stopped = false; // Xeni is quitting
let interval = null;
let baseline = null; // { at (ms, monotonic), cpu: { idle, total }, net: Map | null }
let lastCpu = 0;

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const t = cpu.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
  }
  return { idle, total };
}

function snapshot() {
  return { at: performance.now(), cpu: cpuTimes(), net: netstats.readCounters() };
}

// Bytes moved by one adapter between two readings: never negative, never impossibly many.
function moved(before, now, seconds) {
  const delta = now - before;
  return Number.isFinite(delta) && delta > 0 && delta <= MAX_BYTES_PER_SECOND * seconds ? delta : 0;
}

// { down, up } in bytes per second, or null if the counters can't be read.
function netSpeeds(previous, next, seconds) {
  if (!previous || !next) return null;
  let received = 0;
  let sent = 0;
  for (const [id, now] of next) {
    const before = previous.get(id);
    if (!before) continue; // new: counted from the next sample
    received += moved(before.received, now.received, seconds);
    sent += moved(before.sent, now.sent, seconds);
  }
  return { down: received / seconds, up: sent / seconds };
}

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

function sample() {
  const next = snapshot();
  const previous = baseline;
  baseline = next;
  const ms = previous ? next.at - previous.at : 0;
  if (!(ms > 0) || ms > MAX_GAP_MS) return; // start over from this one
  const seconds = ms / 1000;
  const net = netSpeeds(previous.net, next.net, seconds);
  const idle = next.cpu.idle - previous.cpu.idle;
  const total = next.cpu.total - previous.cpu.total;
  if (total > 0) lastCpu = clamp(100 * (1 - idle / total), 0, 100);
  const ramTotal = os.totalmem();
  const ramUsed = clamp(ramTotal - os.freemem(), 0, ramTotal);
  // Plain numbers only, rounded and in range.
  const message = {
    net: net !== null,
    down: net ? Math.round(clamp(net.down, 0, MAX_SPEED)) : 0,
    up: net ? Math.round(clamp(net.up, 0, MAX_SPEED)) : 0,
    cpu: Math.round(lastCpu * 10) / 10,
    ramUsed: Math.round(ramUsed),
    ramTotal: Math.round(ramTotal),
  };
  try {
    send(message);
  } catch {
    // The window may be gone.
  }
}

// Sample while wanted and not paused; every start takes a fresh baseline.
function update() {
  const run = wanted && !paused && !stopped;
  if (run && !interval) {
    try {
      baseline = snapshot();
    } catch {
      baseline = null;
    }
    interval = setInterval(() => {
      try {
        sample();
      } catch {
        baseline = null; // try again from the next one
      }
    }, SAMPLE_MS);
  } else if (!run && interval) {
    clearInterval(interval);
    interval = null;
    baseline = null;
  }
}

// sendSample({ net, down, up, cpu, ramUsed, ramTotal }): a sample to the renderer.
function init(sendSample) {
  send = sendSample;
}

function setWanted(value) {
  wanted = value === true;
  update();
}

function setPaused(value) {
  paused = value === true;
  update();
}

function stop() {
  stopped = true;
  update();
}

module.exports = { init, setWanted, setPaused, stop };

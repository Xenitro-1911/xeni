// A pretend agent for trying Xeni's agent UI (development only, not packaged). It acts like
// XeniRelay.exe: it reads %APPDATA%\Xeni\agent-hub.json and posts Claude-shaped hooks to the
// running hub as the profile 'dev-mock'.
//
//   node tools/agent-mock.js working|done|permission|question|error [--sessions N] [--profile dev-mock]
//
// Xeni must be running with XENI_AGENTS_DEV=1 (the hub accepts 'dev-mock' only then).
//   working     N sessions start working (a tool is running)
//   done        N sessions finish a turn
//   permission  N permission requests, held until you answer in Xeni; prints each answer
//   question    N questions (shown read-only)
//   error       N turns ending in an error (until the next "working")
// Session ids are mock-1 ... mock-N, so running "working" and then "done" with the same
// --sessions moves the same sessions.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const args = process.argv.slice(2);
const mode = args[0];
const flag = (name, fallback) => {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const count = Math.min(Math.max(parseInt(flag('--sessions', '1'), 10) || 1, 1), 30);
const profileId = flag('--profile', 'dev-mock');
const modes = ['working', 'done', 'permission', 'question', 'error'];
if (!modes.includes(mode)) {
  console.error('usage: node tools/agent-mock.js working|done|permission|question|error [--sessions N] [--profile dev-mock]');
  process.exit(2);
}

let hub;
try {
  hub = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA || '', 'Xeni', 'agent-hub.json'), 'utf8'));
} catch {
  console.error('No agent-hub.json: start Xeni with XENI_AGENTS_DEV=1 first.');
  process.exit(1);
}

function post(hook, payload) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ payload, agent: 'claude', profileId, hook, t: Date.now() });
    const req = http.request({ host: '127.0.0.1', port: hub.port, path: '/v1/hook', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Xeni-Token': hub.token } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (err) => resolve({ status: 0, body: err.code || 'error' }));
    req.end(body);
  });
}

const base = (n) => ({ session_id: `mock-${n}`, cwd: `C:\\Mock\\project-${n}` });
const results = (label, list) => list.forEach((r, i) => console.log(`${label} #${i + 1}: HTTP ${r.status}${r.body ? ` ${r.body}` : ''}`));

(async () => {
  const sessions = Array.from({ length: count }, (_, i) => i + 1);
  if (mode === 'working') {
    results('working', await Promise.all(sessions.map(async (n) => {
      await post('UserPromptSubmit', { ...base(n), prompt: 'mock' });
      return post('PreToolUse', { ...base(n), tool_name: 'Edit', tool_input: { file_path: `C:\\Mock\\project-${n}\\file${n}.js` } });
    })));
  } else if (mode === 'done') {
    results('done', await Promise.all(sessions.map((n) => post('Stop', base(n)))));
  } else if (mode === 'error') {
    results('error', await Promise.all(sessions.map((n) => post('StopFailure', { ...base(n), error: 'rate_limit' }))));
  } else if (mode === 'question') {
    results('question', await Promise.all(sessions.map((n) => post('PreToolUse', {
      ...base(n), tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: `Which framework for project ${n}?`, header: 'Framework', multiSelect: false, options: [{ label: 'React' }, { label: 'Vue' }] }] },
    }))));
  } else {
    console.log(`Holding ${count} permission request(s) until you answer in Xeni...`);
    results('permission', await Promise.all(sessions.map((n) => post('PermissionRequest', {
      ...base(n), tool_name: 'Bash', tool_input: { command: `npm run build --workspace=app${n}`, description: 'Build the app' },
    }))));
  }
})();

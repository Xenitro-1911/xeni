// The Agent Hub: a loopback listener for the relay (XeniRelay.exe), the session state machine,
// held permission requests, and the profile list. It does not depend on Electron, so the self
// test (tools/agent-hub-selftest.js) can run it on its own.
//
// Xeni only watches agents that the user starts elsewhere: it never launches, drives or types
// into one, never reads agent output, never logs in and never touches credential files.
//
// Relay protocol (loopback HTTP, see the shared contract):
//   POST /v1/hook, header X-Xeni-Token, body { payload, agent, profileId, hook, t } where t is
//   the moment the relay process started (milliseconds since 1970; added so a status hook that
//   arrives late, because the agent runs them in the background, cannot overwrite newer state).
//   204 = nothing to do / no decision. 200 { stdout, exitCode } = the answer to a held permission
//   request. 401 wrong token. 400 bad body. 413 body too large.
//
// Everything that comes from an agent is untrusted text: control characters are stripped and it
// is cut to a length before it reaches the snapshot (see text.js); the renderer shows it as text.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { oneLine, multiLine, baseName } = require('./text');

const MAX_BODY_BYTES = 300 * 1024; // the relay allows 256 KB of hook JSON plus its own fields
const MAX_PENDING = 20;
const MAX_SESSIONS = 200;
const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
// A session that is "working" but has sent no event for this long, with no held request, is shown
// as done: Esc (an interrupt) and a killed agent send no Stop.
const WORKING_STALE_MS = 5 * 60 * 1000;
// Only these hooks, from the session's own agent (not a subagent), close its held requests: the
// turn is over, a new prompt was typed, or the session ended. Every other hook leaves them alone.
const CLOSING_HOOKS = new Set(['Stop', 'UserPromptSubmit', 'SessionEnd']);
// (TRUST_NOTES and MARKERS are the fallback when an adapter does not export TRUST_NOTE / looksLikeConfig.)
// Hooks that can arrive as an oversize event (see the relay): what each one means for a session.
const OVERSIZE_SIGNALS = { Stop: 'done', UserPromptSubmit: 'working', PreModelRequest: 'working', PreToolUse: 'tool', SessionStart: 'session-start', SessionEnd: 'session-end' };
// Payload fields that mark a hook as coming from a subagent (Claude Code adds agent_id
// in subagent contexts); an adapter can also set parsed.subagent.
const SUBAGENT_FIELDS = ['agent_id', 'parent_session_id', 'parent_thread_id', 'subagent_id'];
const TRUST_NOTES = { codex: "Run /hooks once in Codex to review and trust Xeni's hooks." };
const MARKERS = { claude: ['settings.json', 'projects', 'sessions', 'history.jsonl', 'history'], codex: ['config.toml', 'hooks.json', 'sessions', 'history.jsonl'] };
const TOMBSTONE_MS = 60 * 1000;
const UPDATE_MIN_GAP_MS = 100; // at most 10 updates per second
const MAX_PROFILES = 50;
const PROFILE_ID = /^(?:[a-z]{2,12}-[0-9a-f]{8}|dev-mock)$/;
const HOOK_NAME = /^[A-Za-z]{1,40}$/;
const REQUEST_ID = /^[0-9a-f]{16}$/;

function profileIdFor(agent, folder) {
  const key = path.resolve(String(folder)).replace(/[\\/]+$/, '').toLowerCase();
  return `${agent}-${crypto.createHash('sha1').update(key).digest('hex').slice(0, 8)}`;
}

function computeOverall(sessions) {
  if (!sessions.length) return 'none';
  if (sessions.some((s) => s.state === 'attention')) return 'attention';
  const working = sessions.filter((s) => s.state === 'working').length;
  if (working === sessions.length) return 'working';
  if (working === 0) return 'done';
  return 'mixed';
}

// Which tool call a hook is about, from its payload (names and a digest, nothing kept): the call id
// when the agent gives one (tool_use_id), the tool name, and a digest of its input (two hooks
// about the same call carry the same input).
function toolContext(payload) {
  const text = (v, max) => (typeof v === 'string' && v.length <= max ? v : '');
  let inputKey = '';
  if (payload && payload.tool_input !== undefined) {
    try { inputKey = crypto.createHash('sha1').update(JSON.stringify(payload.tool_input) || '').digest('hex').slice(0, 12); } catch { inputKey = ''; }
  }
  return { toolUseId: text(payload && payload.tool_use_id, 200), toolName: text(payload && payload.tool_name, 200), inputKey };
}

function tokenMatches(given, expected) {
  if (typeof given !== 'string') return false;
  // Hash both sides so the compare is constant time whatever the lengths.
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// options:
//   adapters   { claude, codex, ... } (an adapter that is missing is simply not there)
//   store      { load(): saved profiles, save(list) }
//   relayPath  path of XeniRelay.exe, or null when it is missing or fails its hash check
//   hubFile    path of agent-hub.json
//   devMode    true when XENI_AGENTS_DEV=1: accepts profileId 'dev-mock' and keeps the listener on
//   onUpdate   (snapshot) => void, called at most 10 times a second
//   now        clock (tests)
function createHub(options) {
  const adapters = options.adapters || {};
  const store = options.store;
  const relayPath = options.relayPath || null;
  const hubFile = options.hubFile;
  const devMode = Boolean(options.devMode);
  const onUpdate = options.onUpdate || (() => {});
  const now = options.now || Date.now;
  // debug(line): appends to the debug log (XENI_AGENT_DEBUG=1); null when debugging is off. Only names
  // and ids are logged, never a payload.
  const debug = typeof options.debug === 'function' ? options.debug : null;
  const log = (text) => { if (debug) { try { debug(text); } catch { /* logging must never matter */ } } };

  const profiles = new Map(); // profileId -> Profile
  const sessions = new Map(); // key -> internal session
  const pending = new Map(); // requestId -> internal pending request
  const tombstones = new Map(); // key -> { at, t }
  let server = null;
  let starting = null;
  let token = null;
  let stopped = false;
  let emitTimer = null;
  let lastEmit = 0;
  let expireTimer = null;

  const keyOf = (profileId, sessionId) => `${profileId}|${sessionId}`;

  // --- Snapshot and updates -----------------------------------------------------------------

  function devProfile() {
    return { profileId: 'dev-mock', agent: 'claude', name: 'Dev mock', folder: '', connected: true, notes: ['Development only'] };
  }

  function publicSession(s) {
    const out = {
      sessionId: s.sessionId, profileId: s.profileId, agent: s.agent, project: s.project,
      state: s.state, startedAt: s.startedAt, stateSince: s.stateSince,
    };
    if (s.attentionKind) out.attentionKind = s.attentionKind;
    if (s.shownTool) out.tool = s.shownTool;
    if (s.shownSummary) out.summary = s.shownSummary;
    if (s.pendingRequestId) out.pendingRequestId = s.pendingRequestId;
    return out;
  }

  function publicPending(p) {
    const out = {
      requestId: p.requestId, sessionId: p.sessionId, profileId: p.profileId, agent: p.agent, kind: p.kind,
      tool: p.tool, summary: p.summary, answerable: p.answerable, createdAt: p.createdAt,
    };
    if (p.detail) out.detail = p.detail;
    if (p.truncated) out.truncated = true;
    if (p.options) out.options = p.options;
    return out;
  }

  function snapshot() {
    const list = [...sessions.values()].sort((a, b) => a.startedAt - b.startedAt).map(publicSession);
    const profileList = [...profiles.values()].map((p) => ({ ...p, notes: [...p.notes] }));
    if (devMode) profileList.push(devProfile());
    return {
      profiles: profileList,
      sessions: list,
      pending: [...pending.values()].sort((a, b) => a.createdAt - b.createdAt).map(publicPending),
      overall: computeOverall(list),
    };
  }

  function changed() {
    if (stopped || emitTimer) return;
    const wait = Math.max(0, lastEmit + UPDATE_MIN_GAP_MS - now());
    emitTimer = setTimeout(() => {
      emitTimer = null;
      lastEmit = now();
      try { onUpdate(snapshot()); } catch { /* a failing listener must not break the hub */ }
      scheduleExpiry(); // (a change made while an update was waiting did not schedule it)
    }, wait);
    emitTimer.unref?.();
    scheduleExpiry();
  }

  // One timer for the soonest idle expiry (no polling). Sessions with a pending request stay.
  function scheduleExpiry() {
    clearTimeout(expireTimer);
    expireTimer = null;
    let soonest = Infinity;
    for (const s of sessions.values()) {
      if (pendingFor(s.key).length) continue;
      soonest = Math.min(soonest, s.lastEvent + (s.state === 'working' ? WORKING_STALE_MS : SESSION_IDLE_MS));
    }
    if (soonest === Infinity || stopped) return;
    expireTimer = setTimeout(expireSessions, Math.min(Math.max(soonest - now(), 1000), 0x7fffffff));
    expireTimer.unref?.();
  }

  function expireSessions() {
    expireTimer = null;
    let any = false;
    for (const s of [...sessions.values()]) {
      if (pendingFor(s.key).length) continue;
      if (now() - s.lastEvent >= SESSION_IDLE_MS) {
        sessions.delete(s.key);
        any = true;
      } else if (s.state === 'working' && now() - s.lastEvent >= WORKING_STALE_MS) {
        s.base = 'done'; s.tool = undefined; s.summary = undefined;
        refresh(s);
        any = true;
      }
    }
    if (any) changed(); else scheduleExpiry();
  }

  // --- Sessions -----------------------------------------------------------------------------

  function pendingFor(key) {
    const list = [];
    for (const p of pending.values()) if (p.key === key) list.push(p);
    return list.sort((a, b) => a.createdAt - b.createdAt);
  }

  // The public state of a session from its base state, its soft attention and its requests.
  function derive(s) {
    const requests = pendingFor(s.key);
    let state = s.base;
    let kind;
    let pendingRequestId;
    let tool = s.tool;
    let summary = s.summary;
    if (requests.length) {
      state = 'attention';
      kind = requests[0].kind;
      pendingRequestId = requests[0].requestId;
      tool = requests[0].tool;
      summary = oneLine(requests[0].summary, 80);
    } else if (s.soft) {
      state = 'attention';
      kind = s.soft;
      if (s.soft === 'error') { tool = undefined; summary = s.softSummary; }
    }
    const sig = `${state}/${kind || ''}`;
    if (sig !== s.sig) {
      s.sig = sig;
      s.stateSince = now();
    }
    s.state = state;
    s.attentionKind = kind;
    s.pendingRequestId = pendingRequestId;
    s.shownTool = state === 'done' && !kind ? undefined : tool;
    s.shownSummary = state === 'done' && !kind ? undefined : summary;
  }

  const refresh = derive;

  // Forgets a session's requests that were only shown, and, when closeHeld, ends its held ones with
  // 204 (the turn is over or the user answered elsewhere). kinds: optional filter.
  function dropPending(key, kinds, closeHeld) {
    for (const p of pendingFor(key)) {
      if (kinds && !kinds.includes(p.kind)) continue;
      if (p.res && !closeHeld) continue; // a held request is closed only by closing hooks
      pending.delete(p.requestId);
      if (p.res && !p.finished) {
        p.finished = true;
        try { p.res.writeHead(204); p.res.end(); } catch { /* connection gone */ }
      }
    }
  }

  function makeSession(profile, parsed, tAt) {
    if (sessions.size >= MAX_SESSIONS) {
      const candidates = [...sessions.values()].filter((s) => !pendingFor(s.key).length)
        .sort((a, b) => (a.base === 'done' ? 0 : 1) - (b.base === 'done' ? 0 : 1) || a.lastEvent - b.lastEvent);
      if (!candidates.length) return null;
      sessions.delete(candidates[0].key);
    }
    const t = now();
    const s = {
      key: keyOf(profile.profileId, parsed.sessionId), sessionId: parsed.sessionId, profileId: profile.profileId,
      agent: profile.agent, project: '', base: 'done', soft: null, softSummary: undefined, tool: undefined,
      summary: undefined, startedAt: t, stateSince: t, lastEvent: t, lastT: tAt || 0, sig: '',
      state: 'done',
    };
    sessions.set(s.key, s);
    return s;
  }

  function tombstoned(key, tAt) {
    const mark = tombstones.get(key);
    if (!mark) return false;
    if (now() - mark.at > TOMBSTONE_MS) { tombstones.delete(key); return false; }
    return tAt ? tAt <= mark.t : now() - mark.at < 3000;
  }

  function addPending(s, profile, parsed, kind, held, res, meta = {}) {
    const request = parsed.request;
    const requestId = crypto.randomBytes(8).toString('hex');
    const p = {
      requestId, key: s.key, sessionId: s.sessionId, profileId: s.profileId, agent: s.agent, kind,
      tool: oneLine(request.tool || parsed.tool || 'Tool', 60) || 'Tool',
      summary: oneLine(request.summary, 160) || 'Needs your attention',
      createdAt: now(), parsed, res: held ? res : null, finished: false,
      answerable: false,
      // which tool call it is for (to close it when the agent moves on), when it arrived (the relay
      // start time), and whether a subagent asked
      t: meta.t || 0, toolName: meta.toolName || '', inputKey: meta.inputKey || '', toolUseId: meta.toolUseId || '', subagent: meta.subagent === true,
    };
    if (request.detail) {
      p.detail = multiLine(request.detail, 600);
      // true when the adapter cut the text, or it is cut here
      if (request.truncated === true || Array.from(request.detail).length > 600) p.truncated = true;
    }
    if (kind === 'question' && Array.isArray(request.options)) {
      p.options = request.options.map((o) => oneLine(String(o), 80)).filter(Boolean).slice(0, 8);
    }
    if (held) {
      p.answerable = kind === 'permission' ? request.answerable !== false
        : Boolean(request.answerable && adapters[s.agent] && typeof adapters[s.agent].buildAnswerResponse === 'function');
    }
    pending.set(requestId, p);
    if (held) {
      // The agent was killed or gave up: the connection drops, the request is cancelled.
      res.on('close', () => {
        if (p.finished) return;
        p.finished = true;
        if (pending.delete(requestId)) {
          const owner = sessions.get(p.key);
          if (owner) { owner.base = 'working'; derive(owner); }
          log(`attention without a held request: agent=${p.agent} profile=${p.profileId} session=${p.sessionId} hook=PermissionRequest reason=connection-closed`);
          changed();
        }
      });
    }
    return p;
  }

  // The user answered somewhere else (the agent terminal): the agent moved past this held request.
  // The relay connection is answered 204 (no decision), so its hook process ends at once.
  function closeAnsweredElsewhere(p, hook) {
    if (!pending.delete(p.requestId)) return false;
    if (p.res && !p.finished) {
      p.finished = true;
      respondEmpty(p.res, 204);
    }
    log(`request closed: reason=answered-elsewhere agent=${p.agent} profile=${p.profileId} session=${p.sessionId} hook=${hook}`);
    return true;
  }

  // The call id of the PreToolUse that came just before a PermissionRequest for the same tool and input.
  function recentCall(s, ctx, tAt) {
    const hit = (s.recentCalls || []).filter((c) => c.toolName === ctx.toolName && c.inputKey === ctx.inputKey && (!tAt || !c.t || c.t <= tAt)).pop();
    return hit ? hit.toolUseId : '';
  }

  const heldOf = (key) => pendingFor(key).filter((p) => p.res && !p.finished);
  const olderThan = (p, tAt) => !(p.t && tAt) || p.t < tAt; // (no start times: it arrived first)

  // A PreToolUse for a tool call: held requests of other, older calls are over. The same call (same
  // id, or same tool and input when an id is missing) is not.
  function closeOtherCalls(key, hook, tAt, ctx) {
    for (const p of heldOf(key)) {
      const sameInput = ctx.toolName && ctx.toolName === p.toolName && ctx.inputKey === p.inputKey;
      // A PreToolUse that arrives after its own PermissionRequest (they run in the background) names
      // the call of that request: remember its id.
      if (!p.toolUseId && sameInput && !(p.t && tAt && tAt > p.t)) { p.toolUseId = ctx.toolUseId; continue; }
      if (!olderThan(p, tAt)) continue;
      if (ctx.toolUseId && p.toolUseId ? ctx.toolUseId === p.toolUseId : sameInput) continue;
      closeAnsweredElsewhere(p, hook);
    }
  }

  // PostToolUse / PostToolUseFailure: the call finished, so its held request is over. By call id; else
  // the oldest held request for the same tool name. A subagent only closes a request by its own call id.
  function closeFinishedCall(key, hook, tAt, ctx, subagent) {
    const held = heldOf(key).filter((p) => olderThan(p, tAt));
    let match = ctx.toolUseId ? held.find((p) => p.toolUseId === ctx.toolUseId) : null;
    if (!match && !subagent) {
      const named = held.filter((p) => ctx.toolName && p.toolName === ctx.toolName && (!ctx.toolUseId || !p.toolUseId));
      match = named.find((p) => ctx.inputKey && p.inputKey === ctx.inputKey) || named[0] || null;
    }
    return match ? closeAnsweredElsewhere(match, hook) : false;
  }

  // Debug log: a session went to attention without a held request, and why.
  function noHeld(profile, parsed, hook, reason) {
    log(`attention without a held request: agent=${profile.agent} profile=${profile.profileId} session=${parsed.sessionId} hook=${hook} reason=${reason}`);
  }

  // Applies one signal. Returns true if the held response (res) was taken over.
  // subagent: the hook came from a subagent, which shares its parent's session id.
  function apply(profile, hook, parsed, tAt, res, subagent, ctx = {}) {
    const signal = parsed.signal;
    if (signal === 'ignore') return false;
    // A subagent finishing or starting says nothing about the session, and cannot close its requests.
    if (subagent && (signal === 'done' || signal === 'session-end' || signal === 'session-start')) return false;
    const closing = CLOSING_HOOKS.has(hook) && !subagent;
    const key = keyOf(profile.profileId, parsed.sessionId);
    if (tombstoned(key, tAt) && signal !== 'session-start') return false;
    let s = sessions.get(key);
    if (!s) {
      if (signal === 'session-end' || signal === 'tool-done') return false; // (nothing to close or show)
      s = makeSession(profile, parsed, tAt);
      if (!s) return false;
    }
    const holdable = hook === 'PermissionRequest' && parsed.request &&
      (signal === 'attention-permission' || (signal === 'attention-question' && parsed.request.answerable));
    // A status hook that arrives after a newer one is stale: ignored (held requests are live).
    if (!holdable && tAt && s.lastT && tAt < s.lastT) return false;
    if (tAt) s.lastT = Math.max(s.lastT, tAt);
    s.lastEvent = now();
    if (parsed.cwd) {
      const project = oneLine(baseName(parsed.cwd), 60);
      if (project) s.project = project;
    }
    let taken = false;
    // remember recent PreToolUse call ids (a few per session)
    if (hook === 'PreToolUse' && ctx.toolUseId) {
      s.recentCalls = [...(s.recentCalls || []), { toolUseId: ctx.toolUseId, toolName: ctx.toolName, inputKey: ctx.inputKey, t: tAt }].slice(-8);
    }

    switch (signal) {
      case 'session-start':
        tombstones.delete(key);
        dropPending(key, undefined, closing);
        s.base = 'done'; s.soft = null; s.tool = undefined; s.summary = undefined;
        break;
      case 'working':
        dropPending(key, undefined, closing);
        // A new model request (Codex) from the session itself: earlier held requests were answered.
        if (hook === 'PreModelRequest' && !subagent) for (const p of heldOf(key)) if (olderThan(p, tAt)) closeAnsweredElsewhere(p, hook);
        s.base = 'working'; s.soft = null; s.tool = undefined; s.summary = undefined;
        break;
      case 'tool-done': // PostToolUse / PostToolUseFailure
        if (closeFinishedCall(key, hook, tAt, ctx, subagent)) s.base = 'working';
        break;
      case 'tool': {
        if (!subagent && hook === 'PreToolUse') closeOtherCalls(key, hook, tAt, ctx);
        const held = pendingFor(key).some((p) => p.res);
        if (held || s.soft === 'error') break; // still waiting on the user, or the turn failed
        dropPending(key); // a non-held question or permission notice is over once the agent moves on
        if (s.soft && s.soft !== 'error') s.soft = null;
        s.base = 'working';
        s.tool = oneLine(parsed.tool || '', 40) || undefined;
        s.summary = oneLine(parsed.summary || '', 80) || undefined;
        break;
      }
      case 'attention-permission':
      case 'attention-question': {
        const kind = signal === 'attention-permission' ? 'permission' : 'question';
        if (parsed.request) {
          // A newer question replaces an older one that was only shown, never held.
          for (const p of pendingFor(key)) if (!p.res && p.kind === kind) pending.delete(p.requestId);
          if (holdable && pending.size < MAX_PENDING) {
            addPending(s, profile, parsed, kind, true, res, { t: tAt, subagent, toolName: ctx.toolName || parsed.tool, inputKey: ctx.inputKey, toolUseId: ctx.toolUseId || recentCall(s, ctx, tAt) });
            taken = true;
          } else if (kind === 'question' && pending.size < MAX_PENDING) {
            addPending(s, profile, parsed, kind, false, null); // shown read-only
            noHeld(profile, parsed, hook, holdable ? 'max-pending' : 'not-holdable');
          } else {
            s.soft = kind; // too many pending, or nothing to hold: attention without a request
            noHeld(profile, parsed, hook, holdable ? 'max-pending' : 'not-holdable');
          }
        } else if (!pendingFor(key).some((p) => p.kind === kind)) {
          s.soft = kind; // for example the permission notice with no held request
          noHeld(profile, parsed, hook, 'no-parsed-request');
        }
        break;
      }
      case 'attention-error':
        dropPending(key, undefined, closing);
        s.soft = 'error';
        s.softSummary = oneLine(parsed.summary || 'The turn ended with an error', 80);
        break;
      case 'clear-attention':
        dropPending(key, ['question']);
        if (s.soft && s.soft !== 'error') s.soft = null;
        s.base = 'working';
        break;
      case 'done':
        dropPending(key, undefined, closing); // (an idle notice, which is also "done", closes nothing)
        if (s.soft !== 'error') s.soft = null;
        s.base = 'done'; s.tool = undefined; s.summary = undefined;
        break;
      case 'session-end':
        dropPending(key, undefined, true);
        sessions.delete(key);
        tombstones.set(key, { at: now(), t: tAt || 0 });
        if (tombstones.size > MAX_SESSIONS) tombstones.delete(tombstones.keys().next().value);
        changed();
        return false;
      default:
        return false;
    }
    refresh(s);
    changed();
    return taken;
  }

  // --- The listener -------------------------------------------------------------------------

  function respondEmpty(res, code) {
    try { res.writeHead(code, { Connection: 'close' }); res.end(); } catch { /* gone */ }
  }

  function handleRequest(req, res) {
    if (!tokenMatches(req.headers['x-xeni-token'], token)) {
      req.resume();
      return respondEmpty(res, 401);
    }
    if (req.method !== 'POST' || req.url !== '/v1/hook') {
      req.resume();
      return respondEmpty(res, 404);
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      req.resume();
      return respondEmpty(res, 413);
    }
    const chunks = [];
    let size = 0;
    let tooBig = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { tooBig = true; chunks.length = 0; return; }
      if (!tooBig) chunks.push(chunk);
    });
    req.on('error', () => {});
    req.on('end', () => {
      if (tooBig) return respondEmpty(res, 413);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return respondEmpty(res, 400);
      }
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.agent !== 'string' ||
          typeof body.profileId !== 'string' || typeof body.hook !== 'string' ||
          !body.payload || typeof body.payload !== 'object' || Array.isArray(body.payload) ||
          !PROFILE_ID.test(body.profileId) || !HOOK_NAME.test(body.hook)) {
        return respondEmpty(res, 400);
      }
      const profile = body.profileId === 'dev-mock' && devMode ? devProfile() : profiles.get(body.profileId);
      const adapter = adapters[body.agent];
      if (!profile || !adapter || profile.agent !== body.agent) return respondEmpty(res, 204);
      const tAt = Number.isFinite(body.t) && body.t > 0 ? body.t : 0;
      let parsed = null;
      if (body.oversize === true) {
        // The relay did not forward a payload over its limit: only the hook, the session id and
        // the folder. An oversize PermissionRequest is no decision (204); the others still move
        // the session (a Stop that is lost would leave it "working").
        const signal = OVERSIZE_SIGNALS[body.hook];
        const id = body.payload.session_id;
        if (signal && typeof id === 'string' && /^[\w.:-]{1,256}$/.test(id)) {
          parsed = { sessionId: id, cwd: typeof body.payload.cwd === 'string' ? body.payload.cwd.slice(0, 1000) : '', signal };
        }
        if (!parsed) return respondEmpty(res, 204);
      } else {
        try { parsed = adapter.parseHook(body.hook, body.payload); } catch { parsed = null; }
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.sessionId !== 'string') return respondEmpty(res, 204);
      markSeen(profile);
      const subagent = parsed.subagent === true || SUBAGENT_FIELDS.some((f) => typeof body.payload[f] === 'string' && body.payload[f] !== '');
      let taken = false;
      try { taken = apply(profile, body.hook, parsed, tAt, res, subagent, toolContext(body.payload)); } catch { taken = false; }
      log(`hook: agent=${profile.agent} profile=${profile.profileId} session=${parsed.sessionId} hook=${body.hook} signal=${parsed.signal}${subagent ? ' subagent' : ''}${body.oversize === true ? ' oversize' : ''} held=${taken ? 'yes' : 'no'}`);
      if (!taken) respondEmpty(res, 204);
    });
  }

  function writeHubFile(port) {
    fs.mkdirSync(path.dirname(hubFile), { recursive: true });
    const temp = `${hubFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ port, token, pid: process.pid }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temp, hubFile);
  }

  function startListener() {
    if (server || starting || stopped) return starting;
    starting = new Promise((resolve) => {
      token = crypto.randomBytes(32).toString('hex');
      const srv = http.createServer(handleRequest);
      srv.requestTimeout = 10000;
      srv.headersTimeout = 5000;
      srv.on('clientError', (err, socket) => { try { socket.destroy(); } catch { /* gone */ } });
      srv.once('error', () => { starting = null; token = null; resolve(false); });
      srv.listen(0, '127.0.0.1', () => {
        try {
          writeHubFile(srv.address().port);
          server = srv;
          starting = null;
          resolve(true);
        } catch {
          srv.close();
          starting = null;
          token = null;
          resolve(false);
        }
      });
    });
    return starting;
  }

  // Closes the listener at once (synchronous part); returns a promise for the close to finish.
  function closeListener() {
    if (!server) return Promise.resolve();
    const srv = server;
    server = null;
    for (const p of [...pending.values()]) {
      if (p.res && !p.finished) { p.finished = true; respondEmpty(p.res, 204); }
    }
    for (const p of [...pending.values()]) if (p.finished || !p.res) pending.delete(p.requestId);
    try { fs.rmSync(hubFile, { force: true }); } catch { /* best effort */ }
    srv.closeAllConnections?.();
    token = null;
    for (const s of sessions.values()) refresh(s);
    return new Promise((resolve) => srv.close(resolve));
  }

  async function stopListener() {
    if (starting) await starting;
    await closeListener();
  }

  // The listener runs only while at least one profile is connected (always in development mode).
  async function syncListener() {
    if (stopped) return;
    const wanted = devMode || [...profiles.values()].some((p) => p.connected);
    if (wanted) await startListener(); else { await stopListener(); changed(); }
  }

  // --- Profiles -----------------------------------------------------------------------------

  const cleanName = (value) => oneLine(value, 40);

  function persist() {
    try {
      store.save([...profiles.values()].map((p) => ({ profileId: p.profileId, agent: p.agent, name: p.name, folder: p.folder, seenActivity: p.seenActivity === true })));
    } catch { /* the store logs its own failures */ }
  }

  // agent-hub.json left by a Xeni that crashed (its process is gone) is deleted.
  function removeStaleHubFile() {
    try {
      const info = JSON.parse(fs.readFileSync(hubFile, 'utf8'));
      let alive = false;
      if (Number.isInteger(info.pid) && (info.pid !== process.pid || server)) {
        try { process.kill(info.pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
      }
      if (!alive) fs.rmSync(hubFile, { force: true });
    } catch (err) {
      if (err.code !== 'ENOENT') { try { fs.rmSync(hubFile, { force: true }); } catch { /* best effort */ } }
    }
  }

  // The notes of a profile: the agent's, without the trust reminder once the agent has been seen
  // working through our hooks (it is shown again after a restart until then).
  function notesFor(profile, adapterNotes) {
    const trust = (adapters[profile.agent] && adapters[profile.agent].TRUST_NOTE) || TRUST_NOTES[profile.agent];
    const notes = (adapterNotes || []).map((n) => oneLine(n, 300));
    if (!trust) return notes;
    const rest = notes.filter((n) => n !== trust);
    return profile.seenActivity ? rest : [trust, ...rest];
  }

  // The first hook from a profile: its trust reminder goes, for good.
  function markSeen(profile) {
    const known = profiles.get(profile.profileId);
    if (!known || known.seenActivity) return;
    known.seenActivity = true;
    known.notes = notesFor(known, known.notes);
    persist();
    changed();
  }

  async function init() {
    removeStaleHubFile();
    for (const saved of store.load().slice(0, MAX_PROFILES)) {
      profiles.set(saved.profileId, { ...saved, seenActivity: saved.seenActivity === true, connected: false, notes: [] });
    }
    // Quietly repair hooks that are missing or point at another relay (a dev build and an
    // installed copy are different paths).
    for (const profile of profiles.values()) {
      const adapter = adapters[profile.agent];
      if (!adapter) { profile.notes = ['This agent is not supported by this version of Xeni.']; continue; }
      if (!relayPath) { profile.notes = ['The Xeni agent helper is missing, so hooks are not active.']; continue; }
      try {
        const args = { folder: profile.folder, profileId: profile.profileId, relayPath };
        if (await adapter.isConnected(args)) {
          profile.connected = true;
          profile.notes = notesFor(profile, []);
        } else {
          const result = await adapter.connect(args);
          profile.connected = Boolean(result && result.ok);
          profile.notes = result && result.ok ? notesFor(profile, result.notes) : [oneLine(result && result.error ? result.error : 'Could not repair hooks', 160)];
        }
      } catch {
        profile.connected = false;
      }
    }
    await syncListener();
    changed();
  }

  async function scan() {
    const found = [];
    const have = new Set([...profiles.values()].map((p) => `${p.agent}|${path.resolve(p.folder).toLowerCase()}`));
    for (const [agent, adapter] of Object.entries(adapters)) {
      try {
        for (const f of await adapter.scan()) {
          if (!f || typeof f.folder !== 'string') continue;
          found.push({
            agent, folder: f.folder, suggestedName: cleanName(f.suggestedName) || agent,
            alreadyAdded: have.has(`${agent}|${path.resolve(f.folder).toLowerCase()}`),
          });
        }
      } catch { /* one adapter failing must not hide the others */ }
    }
    return found;
  }

  async function looksLikeConfig(agent, adapter, folder) {
    try {
      if (typeof adapter.looksLikeConfig === 'function') return Boolean(await adapter.looksLikeConfig(folder));
      for (const marker of MARKERS[agent] || []) {
        try { await fs.promises.access(path.join(folder, marker)); return true; } catch { /* next marker */ }
      }
    } catch { /* unreadable: not a config folder */ }
    return false;
  }

  async function connect(input) {
    if (!input || typeof input !== 'object') return { ok: false, error: 'invalid request' };
    const { agent, folder, name } = input;
    const adapter = typeof agent === 'string' ? adapters[agent] : null;
    if (!adapter) return { ok: false, error: 'unknown agent' };
    if (typeof folder !== 'string' || !folder || folder.length > 400 || !path.isAbsolute(folder)) return { ok: false, error: 'invalid folder' };
    if (!relayPath) return { ok: false, error: 'The Xeni agent helper is missing or failed its integrity check.' };
    const resolved = path.resolve(folder).replace(/[\\/]+$/, '') || folder;
    const profileId = profileIdFor(agent, resolved);
    if (!profiles.has(profileId) && profiles.size >= MAX_PROFILES) return { ok: false, error: 'too many profiles' };
    // A folder that is not yet a profile must look like the agent's config folder (the markers that
    // scan uses): a wrong pick would otherwise get a settings file of its own.
    if (!profiles.has(profileId) && !(await looksLikeConfig(agent, adapter, resolved))) {
      const label = agent === 'claude' ? 'Claude Code' : 'Codex';
      return { ok: false, error: `That folder doesn't look like a ${label} config folder (it has none of: ${(MARKERS[agent] || []).join(', ')}). Pick the folder that holds them, for example ${agent === 'claude' ? '.claude' : '.codex'} in your user folder.` };
    }
    let result;
    try {
      result = await adapter.connect({ folder: resolved, profileId, relayPath });
    } catch (err) {
      return { ok: false, error: 'could not install hooks' };
    }
    if (!result || !result.ok) return { ok: false, error: oneLine(result && result.error ? result.error : 'could not install hooks', 200) };
    const existing = profiles.get(profileId);
    const profile = {
      profileId, agent, folder: resolved,
      name: cleanName(name) || existing?.name || cleanName(path.basename(resolved)) || agent,
      connected: true, seenActivity: existing ? existing.seenActivity === true : false, notes: [],
    };
    profile.notes = notesFor(profile, result.notes);
    profiles.set(profileId, profile);
    persist();
    await syncListener();
    changed();
    return { ok: true, profile: { ...profile, notes: [...profile.notes] } };
  }

  function rename(input) {
    if (!input || typeof input.profileId !== 'string') return { ok: false };
    const profile = profiles.get(input.profileId);
    const name = cleanName(input.name);
    if (!profile || !name) return { ok: false };
    profile.name = name;
    persist();
    changed();
    return { ok: true };
  }

  async function remove(input) {
    if (!input || typeof input.profileId !== 'string') return { ok: false, error: 'invalid request' };
    const profile = profiles.get(input.profileId);
    if (!profile) return { ok: false, error: 'unknown profile' };
    const adapter = adapters[profile.agent];
    // forgetOnly: forget the profile without touching its config files (for example when the file
    // is broken and the hooks cannot be removed).
    if (adapter && input.forgetOnly !== true) {
      try {
        const result = await adapter.disconnect({ folder: profile.folder, profileId: profile.profileId });
        if (!result || !result.ok) return { ok: false, error: oneLine(result && result.error ? result.error : 'could not remove hooks', 200) };
      } catch {
        return { ok: false, error: 'could not remove hooks' };
      }
    }
    for (const s of [...sessions.values()]) {
      if (s.profileId === profile.profileId) { dropPending(s.key, undefined, true); sessions.delete(s.key); }
    }
    profiles.delete(profile.profileId);
    persist();
    await syncListener();
    changed();
    return { ok: true };
  }

  // --- Answers ------------------------------------------------------------------------------

  function finish(p, response) {
    p.finished = true;
    pending.delete(p.requestId);
    const body = JSON.stringify({ stdout: response.stdout, exitCode: response.exitCode });
    try {
      p.res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Connection: 'close' });
      p.res.end(body);
    } catch { /* the agent is gone */ }
    const s = sessions.get(p.key);
    if (s) { s.base = 'working'; s.lastEvent = now(); refresh(s); }
    changed();
  }

  function resolve(input) {
    if (!input || typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId)) return { ok: false };
    if (input.decision !== 'allow' && input.decision !== 'deny') return { ok: false };
    const p = pending.get(input.requestId);
    if (!p || !p.res || p.finished || p.kind !== 'permission') return { ok: false };
    let response;
    try { response = adapters[p.agent].buildPermissionResponse(p.parsed, input.decision); } catch { return { ok: false }; }
    if (!response || typeof response.stdout !== 'string') return { ok: false };
    finish(p, { stdout: response.stdout, exitCode: Number.isInteger(response.exitCode) ? response.exitCode : 0 });
    return { ok: true };
  }

  // Only when the adapter proves it can pass an answer back (buildAnswerResponse).
  function answer(input) {
    if (!input || typeof input.requestId !== 'string' || !REQUEST_ID.test(input.requestId) || typeof input.option !== 'string') return { ok: false };
    const p = pending.get(input.requestId);
    if (!p || !p.res || p.finished || p.kind !== 'question' || !p.answerable) return { ok: false };
    const adapter = adapters[p.agent];
    let response = null;
    try { response = adapter.buildAnswerResponse ? adapter.buildAnswerResponse(p.parsed, input.option) : null; } catch { response = null; }
    if (!response || typeof response.stdout !== 'string') return { ok: false };
    finish(p, { stdout: response.stdout, exitCode: Number.isInteger(response.exitCode) ? response.exitCode : 0 });
    return { ok: true };
  }

  // Quit: held requests end with 204 (the relays exit silently), agent-hub.json is deleted.
  function stop() {
    clearTimeout(emitTimer);
    clearTimeout(expireTimer);
    emitTimer = expireTimer = null;
    stopped = true;
    return closeListener();
  }

  return {
    init, stop, snapshot, scan, connect, rename, remove, resolve, answer,
    // For tests: where the listener is.
    expireNow: () => expireSessions(), // for tests: run the idle check now
    info: () => ({ port: server ? server.address().port : null, token }),
    syncListener,
  };
}

module.exports = { createHub, profileIdFor, computeOverall, MAX_PENDING, MAX_SESSIONS, SESSION_IDLE_MS };

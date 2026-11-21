// Xeni Agents, the pure parts of the user interface (shared contract: Claude Code and Codex
// status and permissions). Loaded by the page (<script>, as window.XENI_AGENTS_CORE) and by node
// (require, for the tests). Nothing here touches the document or the clock.
//   - cleanSnapshot: a snapshot from main is checked again: only known fields with the expected
//     types, every text from an agent stripped of control characters and cut to its length
//   - overallOf: the overall state again, from the sessions (used when main's value is unusable)
//   - lightSegments: the status light's segments, one per session (at most 6; beyond that they
//     are grouped in proportion to how many sessions are in each state)
//   - alarmQueue: the requests the permission alarm shows, oldest first
//   - formatElapsed: "42s", "7m", "2h 05m"

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.XENI_AGENTS_CORE = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const STATES = ['working', 'done', 'attention'];
  const AGENTS = ['claude', 'codex'];
  const MAX_SEGMENTS = 6;
  const MAX_SESSIONS = 200;
  const MAX_PROFILES = 100;
  const MAX_PENDING = 100;

  // Control characters (including line breaks and tabs), and the invisible marks that can reorder
  // or hide text (bidirectional controls, zero-width characters), become a space or go.
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]+/g;
  const INVISIBLE = /[​-‏‪-‮⁠-⁩﻿]/g;

  // Text from an agent: plain, single-spaced, at most max characters (whole Unicode characters,
  // ending with an ellipsis when cut). Anything that is not a string becomes ''.
  function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    const text = value.replace(INVISIBLE, '').replace(CONTROL, ' ').replace(/ {2,}/g, ' ').trim();
    const chars = Array.from(text);
    return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
  }

  const isId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200;
  const isTime = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

  function cleanProfile(raw) {
    if (!raw || typeof raw !== 'object' || !isId(raw.profileId) || !AGENTS.includes(raw.agent)) return null;
    return {
      profileId: raw.profileId,
      agent: raw.agent,
      name: cleanText(raw.name, 40) || raw.agent,
      folder: typeof raw.folder === 'string' ? raw.folder.slice(0, 1024) : '', // kept exactly: Reconnect sends it back (show it through cleanText)
      connected: raw.connected === true,
      notes: Array.isArray(raw.notes) ? raw.notes.slice(0, 5).map((note) => cleanText(note, 300)).filter(Boolean) : [],
    };
  }

  function cleanSession(raw) {
    if (!raw || typeof raw !== 'object' || !isId(raw.sessionId) || !isId(raw.profileId)) return null;
    if (!AGENTS.includes(raw.agent) || !STATES.includes(raw.state)) return null;
    const session = {
      sessionId: raw.sessionId,
      profileId: raw.profileId,
      agent: raw.agent,
      project: cleanText(raw.project, 60),
      state: raw.state,
      startedAt: isTime(raw.startedAt) ? raw.startedAt : 0,
      stateSince: isTime(raw.stateSince) ? raw.stateSince : 0,
    };
    if (raw.state === 'attention') {
      session.attentionKind = ['permission', 'question', 'error'].includes(raw.attentionKind) ? raw.attentionKind : 'error';
    }
    if (typeof raw.tool === 'string') session.tool = cleanText(raw.tool, 60);
    if (typeof raw.summary === 'string') session.summary = cleanText(raw.summary, 80);
    if (isId(raw.pendingRequestId)) session.pendingRequestId = raw.pendingRequestId;
    return session;
  }

  function cleanRequest(raw) {
    if (!raw || typeof raw !== 'object' || !isId(raw.requestId) || !isId(raw.sessionId) || !isId(raw.profileId)) return null;
    if (!AGENTS.includes(raw.agent) || !['permission', 'question'].includes(raw.kind)) return null;
    const request = {
      requestId: raw.requestId,
      sessionId: raw.sessionId,
      profileId: raw.profileId,
      agent: raw.agent,
      kind: raw.kind,
      tool: cleanText(raw.tool, 60),
      summary: cleanText(raw.summary, 160),
      answerable: raw.answerable === true,
      createdAt: isTime(raw.createdAt) ? raw.createdAt : 0,
    };
    if (typeof raw.detail === 'string') request.detail = cleanText(raw.detail, 600);
    if (raw.truncated === true) request.truncated = true; // the detail was cut: it can't be judged here
    if (Array.isArray(raw.options)) request.options = raw.options.slice(0, 8).map((option) => cleanText(option, 60)).filter(Boolean);
    return request;
  }

  function overallOf(sessions) {
    if (!sessions.length) return 'none';
    if (sessions.some((s) => s.state === 'attention')) return 'attention';
    const working = sessions.filter((s) => s.state === 'working').length;
    if (working === sessions.length) return 'working';
    if (working === 0) return 'done';
    return 'mixed';
  }

  const EMPTY = Object.freeze({ profiles: [], sessions: [], pending: [], overall: 'none' });

  // A snapshot from main, or the empty one when it is not usable. A session of an unknown profile
  // is kept (its profile may arrive in the next update); a request of an unknown session too.
  function cleanSnapshot(raw) {
    if (!raw || typeof raw !== 'object') return { profiles: [], sessions: [], pending: [], overall: 'none' };
    const list = (value, max, clean) => (Array.isArray(value) ? value.slice(0, max).map(clean).filter(Boolean) : []);
    const profiles = list(raw.profiles, MAX_PROFILES, cleanProfile);
    const sessions = list(raw.sessions, MAX_SESSIONS, cleanSession);
    const pending = list(raw.pending, MAX_PENDING, cleanRequest);
    // The overall state is derived from the sessions: it cannot disagree with the segments.
    return { profiles, sessions, pending, overall: overallOf(sessions) };
  }

  // The light's segments: [{ state }, ...], at most MAX_SEGMENTS. Up to that many sessions: one
  // each, in the order they started. More: the segments are shared out in proportion to the
  // number of sessions in each state (largest remainder), every state present keeping at least
  // one, in the order attention, working, done.
  function lightSegments(sessions, max = MAX_SEGMENTS) {
    if (!sessions.length) return [];
    if (sessions.length <= max) {
      return [...sessions].sort((a, b) => a.startedAt - b.startedAt).map((s) => ({ state: s.state }));
    }
    const order = ['attention', 'working', 'done'];
    const counts = order.map((state) => sessions.filter((s) => s.state === state).length);
    const present = counts.filter((count) => count > 0).length;
    const spare = max - present;
    const total = sessions.length;
    const shares = counts.map((count) => (count ? 1 + ((count - 1) * spare) / Math.max(1, total - present) : 0));
    const given = shares.map((share) => Math.floor(share));
    let left = max - given.reduce((sum, n) => sum + n, 0);
    const byRemainder = shares
      .map((share, index) => ({ index, rest: share - Math.floor(share) }))
      .filter(({ index }) => counts[index] > 0)
      .sort((a, b) => b.rest - a.rest);
    for (let i = 0; left > 0 && byRemainder.length; i = (i + 1) % byRemainder.length, left--) given[byRemainder[i].index] += 1;
    const out = [];
    order.forEach((state, index) => {
      for (let n = 0; n < given[index]; n++) out.push({ state });
    });
    return out;
  }

  // The permission alarm's queue: requests (permission and question) of the snapshot, oldest first
  // (ties by id, so the order never flickers).
  function alarmQueue(pending) {
    return [...pending].sort((a, b) => a.createdAt - b.createdAt || (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  }

  function formatElapsed(ms) {
    const seconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
  }

  return Object.freeze({ EMPTY, MAX_SEGMENTS, cleanText, cleanSnapshot, overallOf, lightSegments, alarmQueue, formatElapsed });
});

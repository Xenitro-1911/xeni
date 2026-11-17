// Xeni Agents in the page, part 3: the mascot's status light (top-left of the mascot). With no
// sessions it is the skin's own light, untouched. With sessions the skin's light is hidden and a
// small segmented circle takes its place: one segment per session (at most 6; beyond that the
// segments are shared out in proportion to the states), blue working, green done, red attention.
// Any session in attention: the whole light is red and pulses slowly. Colour changes fade over
// about 300 ms (a CSS fill transition; the glow's colour is a registered property that
// transitions too). All of it is in agents.css.
//
// The art is a group at the end of #mascot (the mascot's own SVG, as privacy.js mounts its sticks),
// so it follows every transform of the mascot: docked, small, eating, landing, yawning. A skin
// change replaces the mascot's children, the group too: it is built again on xeni:mascot-skin (the
// listener exists only while the light is shown), and its place and size are read from the new
// skin's .status-light. The body's glow (.mascot-glow) is never touched: only the
// light's own glow (.status-glow) takes the colour.
// Loaded after agents-store.js and app.js (mascotWrap, mascot).

(function () {
  const A = window.XeniAgents;
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MIN_RADIUS = 3.2; // the smallest light drawn (some skins have a tiny one), in art units
  const DEFAULT_LIGHT = { cx: 13, cy: 14, r: 7 };

  const statusGlow = mascotWrap.querySelector('.status-glow');
  let svg = null; // the group while the light is shown
  let paths = []; // its segments
  let shape = ''; // what the segments were drawn for: geometry and count
  let listening = false;

  // The skin's own light: where it is and how big.
  function skinLight() {
    const light = mascot.querySelector('.status-light');
    const read = (name, fallback) => {
      const value = light ? Number(light.getAttribute(name)) : NaN;
      return Number.isFinite(value) ? value : fallback;
    };
    return { cx: read('cx', DEFAULT_LIGHT.cx), cy: read('cy', DEFAULT_LIGHT.cy), r: Math.max(MIN_RADIUS, read('r', DEFAULT_LIGHT.r)) };
  }

  // A wedge of the circle from angle a to b (radians, from the top, clockwise).
  function wedge(cx, cy, r, a, b) {
    const point = (angle) => `${(cx + r * Math.sin(angle)).toFixed(2)} ${(cy - r * Math.cos(angle)).toFixed(2)}`;
    return `M${cx} ${cy}L${point(a)}A${r} ${r} 0 ${b - a > Math.PI ? 1 : 0} 1 ${point(b)}Z`;
  }

  function build(count, light) {
    svg = document.createElementNS(SVG_NS, 'g');
    svg.setAttribute('class', 'agent-light');
    svg.setAttribute('aria-hidden', 'true');
    paths = [];
    // A gap between segments that scales with the light, so a small light keeps its segments.
    const gap = count > 1 ? Math.min(0.5, (0.9 / light.r) * 1.4) : 0;
    for (let index = 0; index < count; index++) {
      let node;
      if (count === 1) {
        node = document.createElementNS(SVG_NS, 'circle');
        node.setAttribute('cx', String(light.cx));
        node.setAttribute('cy', String(light.cy));
        node.setAttribute('r', String(light.r));
      } else {
        const start = (index / count) * 2 * Math.PI + gap / 2;
        const end = ((index + 1) / count) * 2 * Math.PI - gap / 2;
        node = document.createElementNS(SVG_NS, 'path');
        node.setAttribute('d', wedge(light.cx, light.cy, light.r, start, end));
      }
      node.setAttribute('class', 'agent-seg');
      svg.append(node);
      paths.push(node);
    }
    mascot.append(svg);
  }

  function colorOf(state) {
    return A.STATE_COLORS[state];
  }

  function render() {
    const { sessions, overall } = A.store.snapshot;
    if (overall === 'none') {
      hide();
      return;
    }
    const segments = A.core.lightSegments(sessions);
    const light = skinLight();
    const key = `${segments.length}:${light.cx}:${light.cy}:${light.r}`;
    if (!svg || key !== shape || !svg.isConnected) {
      if (svg) svg.remove();
      build(segments.length, light);
      shape = key;
      mascotWrap.classList.add('agent-light-on');
      if (!listening) {
        document.addEventListener('xeni:mascot-skin', render);
        listening = true;
      }
    }
    const attention = overall === 'attention';
    svg.classList.toggle('attention', attention);
    segments.forEach((segment, index) => {
      paths[index].style.fill = colorOf(attention ? 'attention' : segment.state);
    });
    // The light's glow: red on attention, else blue while anything works, else green.
    const glow = attention ? 'attention' : overall === 'done' ? 'done' : 'working';
    statusGlow.classList.add('agent-glow');
    statusGlow.style.setProperty('--agent-glow', colorOf(glow));
  }

  // No sessions: everything this file added goes, and the skin's light is back as it was.
  function hide() {
    if (svg) svg.remove();
    svg = null;
    paths = [];
    shape = '';
    mascotWrap.classList.remove('agent-light-on');
    statusGlow.classList.remove('agent-glow');
    statusGlow.style.removeProperty('--agent-glow');
    if (listening) {
      document.removeEventListener('xeni:mascot-skin', render);
      listening = false;
    }
  }

  A.subscribe(render);
  render();
})();

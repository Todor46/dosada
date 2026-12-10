// /game socket: inputs up, snapshots and one-off events down.
// Other surfers, boats, and rockets are drawn from a short snapshot history, about 100ms late.
import { angleDiff } from './geo.js';
import { decodeFrame } from './sim/weather.js';

const DELAY = 100;
// Monotonic ms epoch on this machine; sharedNow() adds the measured server offset.
const localNow = () => performance.timeOrigin + performance.now();

export function createNet() {
  let ws = null;
  let id = null;
  let full = false;
  let retry = 2000;
  const snaps = [];
  let latest = null;
  const handlers = { welcome: () => {}, snap: () => {}, event: () => {}, full: () => {}, lobby: () => {}, chat: () => {}, weather: () => {} };
  // Server clock: offset from the ping with the smallest round trip (the least queueing noise).
  let offset = 0;
  let synced = false;
  const clockSamples = [];
  let pingTimer = null;
  function ping() {
    send({ type: 'ping', c: localNow() });
  }
  function onPong(m) {
    const now = localNow();
    const rtt = now - m.c;
    if (!(rtt >= 0 && rtt < 10000) || !Number.isFinite(m.t)) return;
    clockSamples.push({ rtt, off: m.t - (m.c + rtt / 2) });
    if (clockSamples.length > 10) clockSamples.shift();
    let best = clockSamples[0];
    for (const s of clockSamples) if (s.rtt < best.rtt) best = s;
    offset = best.off;
    synced = true;
  }

  function send(obj) {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function connect() {
    if (full) return;
    const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/game`;
    const sock = new WebSocket(url);
    ws = sock;
    sock.onopen = () => {
      retry = 2000;
      // 5 quick pings to sync, then one every 30 s so slow clock drift is tracked.
      for (let i = 0; i < 5; i++) setTimeout(ping, i * 200);
      clearInterval(pingTimer);
      pingTimer = setInterval(ping, 30000);
    };
    sock.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.type === 'welcome') {
        id = m.id;
        handlers.welcome(m);
      } else if (m.type === 'full') {
        full = true;
        handlers.full(m);
        sock.close();
      } else if (m.type === 'snap') {
        latest = m;
        snaps.push({ t: performance.now(), snap: m });
        const now = performance.now();
        while (snaps.length > 2 && now - snaps[0].t > 500) snaps.shift();
        handlers.snap(m);
      } else if (m.type === 'event') handlers.event(m);
      else if (m.type === 'lobby') handlers.lobby(m);
      else if (m.type === 'chat') handlers.chat(m);
      else if (m.type === 'pong') onPong(m);
      else if (m.type === 'weather') {
        // Before any pong, the message's own server time is a rough first sync (off by rtt/2).
        if (!synced && Number.isFinite(m.now)) offset = m.now - localNow();
        handlers.weather(decodeFrame(m.frame || null), m.now);
      }
    };
    sock.onclose = () => {
      ws = null;
      clearInterval(pingTimer);
      if (full) return;
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 10000);
    };
  }

  function sample(delay = DELAY) {
    if (!snaps.length) return { players: [], boats: [], rockets: [], nets: [] };
    const target = performance.now() - delay;
    let i = 0;
    while (i < snaps.length - 1 && snaps[i + 1].t <= target) i++;
    const a = snaps[i];
    const b = snaps[Math.min(snaps.length - 1, i + 1)];
    if (a === b) return a.snap;
    let u = (target - a.t) / (b.t - a.t || 1);
    if (u < 0) u = 0;
    if (u > 1) u = 1;
    return {
      players: lerpList(a.snap.players, b.snap.players, u),
      boats: lerpList(a.snap.boats, b.snap.boats, u),
      rockets: lerpList(a.snap.rockets, b.snap.rockets, u, true),
      nets: lerpList(a.snap.nets, b.snap.nets, u, true),
    };
  }

  return {
    connect,
    send,
    sample,
    /** ms epoch on the server's clock (Date.now()-like before the first sync). */
    sharedNow() {
      return localNow() + offset;
    },
    get clock() {
      return { offset, synced, rtt: clockSamples.length ? Math.min(...clockSamples.map((s) => s.rtt)) : null };
    },
    on(type, fn) {
      handlers[type] = fn;
    },
    get id() {
      return id;
    },
    get latest() {
      return latest;
    },
    get connected() {
      return !!(ws && ws.readyState === 1);
    },
  };
}

function lerpList(A, B, u, vel) {
  const a = A || [],
    b = B || [];
  const mapB = new Map(b.map((p) => [p.id, p]));
  const seen = new Set();
  const out = [];
  for (const p of a) {
    seen.add(p.id);
    const q = mapB.get(p.id);
    if (!q) continue;
    const jump = Math.hypot((q.x || 0) - (p.x || 0), (q.z || 0) - (p.z || 0)) > 120;
    if (jump) out.push(q);
    else out.push(mix(p, q, u, vel));
  }
  for (const q of b) if (!seen.has(q.id)) out.push(q);
  return out;
}

function mix(p, q, u, vel) {
  const o = { ...q };
  o.x = p.x + (q.x - p.x) * u;
  o.z = p.z + (q.z - p.z) * u;
  if (p.h != null && q.h != null) o.h = p.h + angleDiff(q.h, p.h) * u;
  if (p.lean != null && q.lean != null) o.lean = p.lean + (q.lean - p.lean) * u;
  if (p.speed != null && q.speed != null) o.speed = p.speed + (q.speed - p.speed) * u;
  if (vel && p.y != null && q.y != null) o.y = p.y + (q.y - p.y) * u;
  return o;
}

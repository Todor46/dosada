// One shared Boka. Clients send inputs; this ticks the bay at 20 Hz and broadcasts snapshots.
import { mulberry32 } from './rng.js';
import { buildWaterMask } from './watermask.js';
import { Fleet } from './fleet.js';
import { STEP, EMPTY_INPUT, freshPlayer, stepPlayer, damage, knock, muzzle, spawnPose, NET_COOLDOWN, NET_SLOW_TIME, NET_SPEED, NET_LIFE, PLANE, MAG, noseDir, isPlane, orientPlane, planeBasis, planeMaxHp, hurtPlane } from './step.js';
import { createMode, MODE_LIST, DEFAULT_MODE } from './modes.js';
import { clamp } from '../geo.js';
import { decodeFrame, playWind } from './weather.js';

const MAX_PLAYERS = 8;
const NET_REACH = 6; // m from a surfer's path that still wraps them
const NET_RANGE = 150; // m within which a throw locks on

function cleanName(s) {
  return String(s || '')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 16);
}
const DT = STEP;
// Crosswind on shots in flight (server-only): acceleration = playWind x k. Under bura (~2.7 m/s of
// play wind) a rocket drifts ~4 m over its ~150 m flight and a net ~6 m; homing still wins.
const ROCKET_WIND = 3;
const NET_WIND = 4;

// Distance from point (px,pz) to the segment (ax,az)-(bx,bz).
function segDist(px, pz, ax, az, bx, bz) {
  const dx = bx - ax,
    dz = bz - az;
  const L2 = dx * dx + dz * dz;
  const t = L2 ? clamp(((px - ax) * dx + (pz - az) * dz) / L2, 0, 1) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

// The bay is either in the lobby (boats idle in free roam behind the menu while people pick a mode)
// or playing the picked mode. Anyone with a name can change the mode, start, or stop.
// timeOfDay: the server's TIME_OF_DAY setting (parseTimeOfDay in sun.js), sent in `welcome` so every
// client derives the same sky time from the shared clock.
// dem: parseDem() result for the real land heights (rocket-vs-hill hits), or null for synthetic ones.
export function createGame(getVessels, defaultMode, getWeather, timeOfDay = { mode: 'real' }, dem = null) {
  const players = new Map();
  const rockets = [];
  const nets = [];
  const rng = mulberry32(0xd05ada);
  let world = null;
  let fleet = null;
  let tickN = 0;
  let rocketSeq = 1;
  let pid = 9; // first id is "a"
  let netSeq = 1;
  const pending = []; // events raised outside a tick (someone left), sent with the next one
  let phase = 'lobby';
  let lobbyMode = MODE_LIST.some((m) => m.id === defaultMode) ? defaultMode : DEFAULT_MODE;
  const chatLog = [];
  // Active weather frame: wire form to relay, decoded form for the sim. env is rebuilt only when it changes.
  let weatherWire = null;
  let weather = null;
  let env = undefined;
  // Optional mode hooks (see modes.js): spawnFor, canRespawn, canFire, fireCooldown, canNet, netHits,
  // canSee, onNetHit, onFire, onAct, onSelfDestruct, onDeal, rocketHitsPlayer, rocketDamage, onPlayerHit, viewFor, onLeave, pins; flags heat, policeRam.
  const modeCtx = {
    fleet: () => fleet,
    world: () => world,
    players: () => [...players.values()],
    dt: DT,
    place: (p) => place(p),
    weather: () => weather,
  };
  let mode = createMode('free', modeCtx);

  function send(ws, obj) {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  }
  function sendAll(obj) {
    const s = JSON.stringify(obj);
    for (const p of players.values()) if (p.ws.readyState === 1) p.ws.send(s);
  }

  // ---------------------------------------------------------------- lobby + chat
  const named = () => [...players.values()].filter((p) => p.name);
  const nameOf = (p) => p.name || `guest ${p.id}`;

  function lobbyBody() {
    return {
      type: 'lobby',
      phase,
      mode: lobbyMode,
      running: phase === 'playing' ? mode.id : null,
      modes: MODE_LIST,
      max: MAX_PLAYERS,
      players: named().map((p) => ({ id: p.id, name: p.name, inGame: !!p.joined, craft: p.craft === 'plane' ? 'plane' : 'paddle' })),
    };
  }
  const broadcastLobby = () => sendAll(lobbyBody());

  function post(m) {
    const e = { type: 'chat', t: Date.now(), ...m };
    chatLog.push(e);
    if (chatLog.length > 50) chatLog.shift();
    sendAll(e);
  }
  const system = (text) => post({ system: true, text });

  function chat(p, raw) {
    const text = String(raw || '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 200);
    if (!text) return;
    const now = Date.now();
    p.chatTimes = (p.chatTimes || []).filter((t) => now - t < 5000);
    if (p.chatTimes.length >= 5) return send(p.ws, { type: 'chat', t: now, system: true, text: 'Slow down a little.', to: p.id });
    p.chatTimes.push(now);
    post({ from: p.id, name: nameOf(p), text });
  }

  // The active mode can pin boats so traffic recycling never removes them (the bounty target).
  function newFleet() {
    const f = new Fleet(world, rng);
    f.pinned = (b) => !!mode.pins?.(b);
    return f;
  }

  // Sunk boats come back, shots in flight vanish: each game starts on a clean bay.
  function freshBay() {
    rockets.length = 0;
    nets.length = 0;
    if (world) fleet = newFleet();
    mode.reset();
  }

  function startGame(by) {
    if (phase !== 'lobby' || !world) return;
    phase = 'playing';
    mode = createMode(lobbyMode, modeCtx);
    freshBay();
    for (const p of named()) {
      p.goals = 0;
      p.role = '';
      p.team = '';
      p.netCool = 0;
      p.joined = true;
    }
    for (const p of named()) {
      if (mode.id === 'dogfight') assignTeam(p);
      place(p);
    }
    console.log(`[game] ${nameOf(by)} started ${mode.name}`);
    system(`${nameOf(by)} started ${mode.name}.`);
    broadcastLobby();
  }

  function stopGame(by) {
    if (phase !== 'playing') return;
    const was = mode.name;
    phase = 'lobby';
    mode = createMode('free', modeCtx);
    freshBay();
    for (const p of players.values()) {
      p.joined = false;
      p.goals = 0;
      p.role = '';
      p.team = '';
      p.disguise = null;
      p.netCool = 0;
      if (world) place(p);
      p.playing = false;
      if (p.craft === 'plane') p.speed = 0;
    }
    console.log(`[game] ${by ? nameOf(by) : 'empty bay'} stopped ${was}`);
    if (by) system(`${nameOf(by)} stopped ${was}. Back to the lobby.`);
    broadcastLobby();
  }

  // Smaller team, or a coin flip when they are even. A respawn keeps the team you already have.
  function assignTeam(p) {
    if (p.team === 'red' || p.team === 'blue') return;
    let red = 0;
    let blue = 0;
    for (const q of players.values()) {
      if (q === p || !q.joined) continue;
      if (q.team === 'red') red++;
      else if (q.team === 'blue') blue++;
    }
    if (red < blue) p.team = 'red';
    else if (blue < red) p.team = 'blue';
    else p.team = Math.random() < 0.5 ? 'red' : 'blue';
  }

  function place(p) {
    if (mode.id === 'dogfight' && p.team !== 'red' && p.team !== 'blue') assignTeam(p);
    const s = mode.spawnFor?.(p) || spawnPose(world, 0);
    // Goal points, role and the net cooldown survive a respawn, so dying can't reset them.
    // The vehicle comes from the mode: dog fight is a Galeb, everything else is a board.
    const keep = {
      id: p.id,
      ws: p.ws,
      queue: p.queue,
      ack: p.ack,
      held: null,
      heldAt: 0,
      name: p.name || '',
      joined: !!p.joined,
      goals: p.goals || 0,
      netCool: p.netCool || 0,
      role: p.role || '',
      team: mode.id === 'dogfight' ? p.team || '' : '',
      craft: mode.id === 'dogfight' ? 'plane' : 'paddle',
      spawnN: (p.spawnN || 0) + 1, // lets the browser notice a server-side respawn
    };
    Object.assign(p, freshPlayer(s.x, s.z, s.h), keep);
    if (p.craft === 'plane') {
      let slot = 0;
      for (const q of players.values()) if (q !== p && q.joined && q.team === p.team) slot++;
      // Dog fight takes off in formation, so every Galeb in a team shares one altitude.
      p.alt = PLANE.spawnAlt + (mode.id === 'dogfight' ? 0 : slot * 18);
      p.speed = PLANE.spawnSpeed;
      orientPlane(p, s.h);
      p.hullMax = planeMaxHp();
      p.hull = p.hullMax;
      p.health = 100;
    }
    p.playing = true;
  }
  modeCtx.respawn = (p) => place(p);

  // Back at the team's flight line. Used when a Galeb hits land, or a hiding boat is sunk.
  function teamRespawn(p, events, why) {
    events.push({ type: 'event', kind: 'teamspawn', by: p.id, x: p.x, z: p.z, why: why || '' });
    place(p);
  }

  // The jet is in the water and the 3 s are up: leave it there and put the pilot on a board beside it.
  function dropToBoard(p, events) {
    const b = planeBasis(p);
    mode.addWreck?.({
      id: 'w' + p.id + '-' + tickN,
      x: p.ditchX || p.x,
      z: p.ditchZ || p.z,
      y: PLANE.ditchAlt,
      qx: p.qx || 0,
      qy: p.qy || 0,
      qz: p.qz || 0,
      qw: p.qw == null ? 1 : p.qw,
      team: p.team || '',
    });
    let x = p.x + b.right.x * 8;
    let z = p.z + b.right.z * 8;
    if (world && !world.isWater(x, z)) {
      x = p.x - b.right.x * 8;
      z = p.z - b.right.z * 8;
    }
    if (world && !world.isWater(x, z)) {
      x = p.x;
      z = p.z;
    }
    const h = p.ditchH || p.h;
    p.craft = 'paddle';
    p.x = x;
    p.z = z;
    p.h = h;
    p.alt = 0;
    p.speed = 0;
    p.health = 100;
    p.alive = true;
    p.playing = true;
    p.ammo = MAG;
    p.reload = 0;
    p.cool = 0;
    p.ditchT = 0;
    p.ditchHold = 0;
    p.plunge = 0;
    p.hull = 0;
    p.hullMax = 0;
    p.qx = 0;
    p.qy = 0;
    p.qz = 0;
    p.qw = 1;
    p.pitch = 0;
    p.roll = 0;
    p.kx = 0;
    p.kz = 0;
    p.aimPitch = 0;
    events.push({ type: 'event', kind: 'ditch', by: p.id, x: p.x, z: p.z, board: true });
  }

  // Paddle or F-16. Locked in once this player is in a running game; the next place() uses it.
  function setCraft(p, craft) {
    if (phase === 'playing' && p.joined) return;
    p.craft = craft === 'plane' ? 'plane' : 'paddle';
    p.pitch = 0;
    p.roll = 0;
    if (p.craft === 'plane') {
      if ((p.alt || 0) < 8) p.alt = PLANE.spawnAlt;
      if (!p.playing) p.speed = 0;
    } else if (!p.playing) p.alt = 0;
  }

  function setWeather(frame) {
    weatherWire = frame || null;
    weather = decodeFrame(weatherWire);
    const w = weather;
    env = w ? { wind: (x, z) => playWind(w, x, z) } : undefined;
    sendAll({ type: 'weather', frame: weatherWire, now: Date.now() });
  }
  setWeather(getWeather?.() ?? null);

  function setWays(ways) {
    if (world?.source === 'osm') return;
    const mask = buildWaterMask(ways, dem);
    world = mask;
    fleet = newFleet();
    rockets.length = 0;
    nets.length = 0;
    mode.reset();
    for (const p of players.values()) {
      place(p);
      if (!p.joined) {
        p.playing = false;
        if (p.craft === 'plane') p.speed = 0;
      }
    }
    console.log(`[game] water mask ${mask.source}, ${(mask.waterFrac * 100).toFixed(1)}% water, ${mask.cols}×${mask.rows}, terrain ${mask.demSource}`);
  }

  function snapshotPlayer(p) {
    return {
      id: p.id,
      name: p.name || p.id,
      x: p.x,
      z: p.z,
      h: p.h,
      speed: p.speed,
      lean: p.lean,
      aimYaw: p.aimYaw || 0,
      aimPitch: p.aimPitch || 0,
      team: p.team || '',
      ditchT: p.ditchT || 0,
      ditchHold: p.ditchHold ? 1 : 0,
      ditchX: p.ditchX || 0,
      ditchZ: p.ditchZ || 0,
      ditchH: p.ditchH || 0,
      plunge: p.plunge ? 1 : 0,
      hp: p.health,
      ammo: p.ammo,
      alive: p.alive,
      heat: p.heat || 0,
      score: p.score || 0,
      kx: p.kx,
      kz: p.kz,
      cool: p.cool,
      reload: p.reload,
      combo: p.combo || 0,
      comboT: p.comboT || 0,
      kills: p.kills || 0,
      hurtT: p.hurtT,
      goals: p.goals || 0,
      netT: p.netT || 0,
      netCool: p.netCool || 0,
      role: p.role || '',
      fuel: p.fuel ?? 1,
      disguise: p.disguise || null,
      craft: p.craft === 'plane' ? 'plane' : 'paddle',
      alt: p.alt || 0,
      pitch: p.pitch || 0,
      roll: p.roll || 0,
      qx: p.qx || 0,
      qy: p.qy || 0,
      qz: p.qz || 0,
      qw: p.qw == null ? 1 : p.qw,
      rollV: p.rollV || 0,
      yawV: p.yawV || 0,
      turnV: p.turnV || 0,
      pitchV: p.pitchV || 0,
      fallV: p.fallV || 0,
      spawnN: p.spawnN || 0,
    };
  }

  function snapBody() {
    return {
      type: 'snap',
      tick: tickN,
      mode: mode.snapshot(),
      // Only surfers in the game: people still in the lobby or typing their name aren't on the water.
      players: [...players.values()].filter((p) => p.joined).map(snapshotPlayer),
      boats: fleet.snapshot(),
      rockets: rockets.map((r) => ({ id: r.id, owner: r.owner, x: r.x, y: r.y, z: r.z, vx: r.vx, vy: r.vy, vz: r.vz })),
      nets: nets.map((n) => ({ id: n.id, owner: n.owner, x: n.x, y: n.y, z: n.z, vx: n.vx, vy: n.vy, vz: n.vz })),
    };
  }

  // A mode can tailor what each player sees (e.g. hide a disguised smuggler from the police).
  function viewFor(p, base) {
    const body = mode.viewFor ? mode.viewFor(p, base) : { ...base };
    body.ack = p.ack;
    return body;
  }

  function broadcastSnap() {
    const base = snapBody();
    for (const p of players.values()) send(p.ws, viewFor(p, base));
  }

  // An event with `to` goes only to that player (e.g. the smuggler's own "you stole X").
  function broadcastEvents(events) {
    for (const e of events) {
      const s = JSON.stringify(e);
      for (const p of players.values()) if (p.ws.readyState === 1 && (!e.to || e.to === p.id)) p.ws.send(s);
    }
  }

  function addClient(ws) {
    if (players.size >= MAX_PLAYERS) {
      send(ws, { type: 'full', msg: 'The bay is full (8 surfers).' });
      setTimeout(() => { try { ws.close(); } catch {} }, 30);
      return;
    }
    const id = (++pid).toString(36);
    const p = { id, ws, queue: [], ack: 0, held: null, heldAt: 0, ...freshPlayer() };
    players.set(id, p);
    if (world) place(p);
    p.playing = false;
    send(ws, { type: 'welcome', id, tick: tickN, chat: chatLog, time: timeOfDay });
    send(ws, { type: 'weather', frame: weatherWire, now: Date.now() });
    send(ws, lobbyBody());
    if (world) {
      send(ws, viewFor(p, snapBody()));
    }
    console.log(`[game] ${id} connected (${players.size}/${MAX_PLAYERS})`);

    ws.on('message', (data) => {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'ping') {
        // clock sync for the shared weather time
        send(ws, { type: 'pong', c: m.c, t: Date.now() });
      } else if (m.type === 'input') {
        const seq = m.seq | 0;
        if (seq <= p.ack) return;
        if (p.queue.length && seq <= p.queue[p.queue.length - 1].seq) return;
        p.queue.push({
          seq,
          up: !!m.up,
          down: !!m.down,
          left: !!m.left,
          right: !!m.right,
          boost: !!m.boost,
          fire: !!m.fire,
          net: !!m.net,
          act: !!m.act,
          aimYaw: Number.isFinite(+m.aimYaw) ? clamp(+m.aimYaw, -Math.PI, Math.PI) : 0,
          rudderL: !!m.rudderL,
          rudderR: !!m.rudderR,
          pitchUp: !!m.pitchUp,
          pitchDown: !!m.pitchDown,
          aimPitch: Number.isFinite(+m.aimPitch) ? clamp(+m.aimPitch, -0.5, 1.2) : 0,
        });
        if (p.queue.length > 12) p.queue.splice(0, p.queue.length - 12);
      } else if (m.type === 'play') {
        // Lobby: this puts your name on the list. Mid-game: you paddle straight in.
        const name = cleanName(m.name);
        if (!name && !p.name) return;
        const fresh = !p.name;
        const old = p.name;
        if (name) p.name = name;
        if (fresh) system(`${p.name} ${phase === 'playing' ? 'joined the game' : 'joined the lobby'}.`);
        else if (old !== p.name) system(`${old} is now ${p.name}.`);
        if (phase === 'playing') {
          if (!p.joined) {
            p.joined = true; // in this game; unlike `playing`, dying doesn't clear it
            p.team = '';
            if (mode.id === 'dogfight') assignTeam(p);
            if (world) place(p);
          }
          p.playing = true;
        }
        broadcastLobby();
      } else if (m.type === 'craft') {
        // The mode picks the vehicle. A craft message from the client is ignored.
      } else if (m.type === 'mode') {
        if (phase !== 'lobby' || !p.name || !MODE_LIST.some((x) => x.id === m.mode) || m.mode === lobbyMode) return;
        lobbyMode = m.mode;
        system(`${p.name} picked ${MODE_LIST.find((x) => x.id === lobbyMode).name}.`);
        broadcastLobby();
      } else if (m.type === 'start') {
        if (p.name) startGame(p);
      } else if (m.type === 'stop') {
        if (p.joined) stopGame(p);
      } else if (m.type === 'chat') {
        chat(p, m.text);
      } else if (m.type === 'deal') {
        if (phase === 'playing' && p.joined) mode.onDeal?.(p, pending);
      } else if (m.type === 'selfdestruct') {
        if (phase === 'playing' && p.joined) mode.onSelfDestruct?.(p, pending);
      } else if (m.type === 'respawn') {
        if (phase !== 'playing' || !p.joined) return;
        if (mode.canRespawn && !mode.canRespawn(p)) return;
        const seq = m.seq | 0;
        if (seq > p.ack) p.ack = seq;
        p.queue = p.queue.filter((i) => i.seq > p.ack);
        p.held = null;
        if (fleet) fleet.removeOwner(p.id);
        if (world) place(p);
        p.playing = true;
      }
    });
    ws.on('error', () => {});
    ws.on('close', () => {
      if (!players.has(id)) return;
      players.delete(id);
      if (fleet) fleet.removeOwner(id);
      for (let i = rockets.length - 1; i >= 0; i--) if (rockets[i].owner === id) rockets.splice(i, 1);
      for (let i = nets.length - 1; i >= 0; i--) if (nets[i].owner === id) nets.splice(i, 1);
      mode.onLeave?.(p, pending);
      console.log(`[game] ${id} left (${players.size}/${MAX_PLAYERS})`);
      if (p.name) system(`${p.name} left.`);
      // Nobody left on the water: back to the lobby so the next group picks their own mode.
      if (phase === 'playing' && ![...players.values()].some((q) => q.joined)) stopGame(null);
      else broadcastLobby();
    });
  }

  function takeInputs(p, now) {
    if (!p.alive || !p.playing) {
      while (p.queue.length) p.ack = p.queue.shift().seq;
      return [EMPTY_INPUT];
    }
    // One command per tick, in order. A late packet skips a tick instead of inventing a second step.
    // If nothing has arrived for a bit, coast to a stop so a closed throttle doesn't stay boosted.
    if (!p.queue.length) {
      if (p.held && now - p.heldAt > 200) return [EMPTY_INPUT];
      return [];
    }
    const budget = p.queue.length >= 4 ? 2 : 1;
    const out = [];
    const n = Math.min(budget, p.queue.length);
    for (let i = 0; i < n; i++) {
      const inp = p.queue.shift();
      p.ack = inp.seq;
      p.held = inp;
      p.heldAt = now;
      p.aimYaw = inp.aimYaw;
      p.aimPitch = inp.aimPitch || 0;
      out.push(inp);
    }
    return out;
  }

  function bodyAlt(q) {
    return q && q.craft === 'plane' ? q.alt || 0 : 1.2;
  }

  function tryFire(p, inp, events) {
    if (!inp.fire || !p.alive || !p.playing || (p.ditchT || 0) > 0 || p.ditchHold || p.plunge) return;
    if (mode.canFire && !mode.canFire(p)) return;
    const fc = mode.fireCooldown?.(p);
    if (fc) {
      // One rocket, then a long cooldown, instead of the 4-round magazine.
      if (p.cool > 0) return;
      p.cool = fc;
    } else {
      if (p.cool > 0 || p.reload > 0 || p.ammo <= 0) return;
      p.ammo--;
      p.cool = 0.35;
      if (p.ammo === 0) p.reload = 1.8;
    }
    p.aimYaw = inp.aimYaw || 0;
    p.aimPitch = inp.aimPitch || 0;
    const m = muzzle(p);
    const aim = p.aimYaw || 0;
    const dir = noseDir(p);
    const f = { x: Math.sin(p.h + aim), z: -Math.cos(p.h + aim) };
    const pf = { x: Math.sin(p.h), z: -Math.cos(p.h) };
    const air = isPlane(p);
    const aaRange = !air && mode.aaRange ? mode.aaRange : 0;
    const see = (q) => (mode.canSee?.(p, q) ?? true);
    const hits = (q) => mode.rocketHitsPlayer(p, q) && see(q);
    let tp = null;
    if (mode.rocketHitsPlayer) {
      const planeT = acquireAircraft(p, dir, air ? 260 : aaRange || 200, hits);
      const surfT = air ? acquireSurfer(p, f, (q) => hits(q) && !isPlane(q), 220) : null;
      tp = planeT || surfT;
    }
    const far = !air && ((tp && isPlane(tp)) || (p.aimPitch || 0) > 0.08);
    const speed = (air ? 145 : far ? 160 : 125) + Math.max(0, p.speed * (dir.x * pf.x + dir.z * pf.z));
    const target = tp || far ? null : acquireTarget(p, f); // (tp || far) binds first: a locked shot does not also chase a boat
    const r = {
      id: rocketSeq++,
      owner: p.id,
      x: m.x,
      y: m.y,
      z: m.z,
      vx: (air || far ? dir.x : f.x) * speed,
      vy: air || far ? dir.y * speed : 2.5,
      vz: (air || far ? dir.z : f.z) * speed,
      life: air ? 2.2 : far ? 700 / Math.max(90, speed) : 1.05,
      aa: far ? 1 : 0,
      targetId: target ? target.id : null,
      targetPid: tp ? tp.id : null,
    };
    rockets.push(r);
    events.push({ type: 'event', kind: 'rocket', id: r.id, owner: p.id, x: r.x, y: r.y, z: r.z, vx: r.vx, vy: r.vy, vz: r.vz });
    mode.onFire?.(p, events);
  }

  function tryNet(p, inp, events) {
    if (!inp.net || !p.alive || !p.playing) return;
    if (mode.canNet && !mode.canNet(p)) return;
    if ((p.netCool || 0) > 0) return;
    p.netCool = mode.netCooldown?.(p) ?? NET_COOLDOWN;
    const aim = p.aimYaw || 0;
    const dir = noseDir(p);
    const f = { x: Math.sin(p.h + aim), z: -Math.cos(p.h + aim) };
    const pf = { x: Math.sin(p.h), z: -Math.cos(p.h) };
    const air = isPlane(p);
    const speed = NET_SPEED + Math.max(0, p.speed * (f.x * pf.x + f.z * pf.z));
    const target = acquireSurfer(p, f, (q) => (mode.netHits?.(p, q) ?? true) && (mode.canSee?.(p, q) ?? true), NET_RANGE, 0.7);
    const y0 = air ? (p.alt || 0) + 0.4 : 1.6;
    let vy = air ? dir.y * Math.min(speed, 90) : 3;
    if (air && target) {
      const dist = Math.hypot(target.x - p.x, target.z - p.z) || 1;
      const t = clamp(dist / speed, 0.25, 2.2);
      vy = (bodyAlt(target) - y0) / t + 3 * t;
    }
    const n = {
      id: netSeq++,
      owner: p.id,
      x: p.x + (air ? dir.x : f.x) * 1.5,
      y: y0,
      z: p.z + (air ? dir.z : f.z) * 1.5,
      vx: (air ? dir.x : f.x) * speed,
      vy,
      vz: (air ? dir.z : f.z) * speed,
      life: air ? 2.4 : NET_LIFE,
      targetId: target ? target.id : null,
    };
    nets.push(n);
    events.push({ type: 'event', kind: 'netfire', id: n.id, owner: p.id, x: n.x, z: n.z });
  }

  // Gentle aim assist toward another surfer roughly in front, like the rockets do for boats.
  function acquireSurfer(p, f, ok = null, range = 120, cone = 0.45) {
    let best = null,
      bs = Infinity;
    for (const q of players.values()) {
      if (q === p || !q.alive || !q.playing) continue;
      if (ok && !ok(q)) continue;
      const dx = q.x - p.x,
        dz = q.z - p.z;
      const d = Math.hypot(dx, dz);
      if (d > range) continue;
      const ang = Math.acos(clamp((dx * f.x + dz * f.z) / (d || 1), -1, 1));
      if (ang > cone) continue;
      const s = d * (1 + ang * 3);
      if (s < bs) {
        bs = s;
        best = q;
      }
    }
    return best;
  }

  // 3D lock for a jet, so a board can aim up at one and a jet can lead another.
  function acquireAircraft(p, dir, range, ok) {
    if (!range) return null;
    let best = null;
    let bs = Infinity;
    const y0 = isPlane(p) ? p.alt || 0 : 1.6;
    for (const q of players.values()) {
      if (q === p || !q.alive || !q.playing || !isPlane(q)) continue;
      if (ok && !ok(q)) continue;
      const dx = q.x - p.x;
      const dy = (q.alt || 0) - y0;
      const dz = q.z - p.z;
      const d = Math.hypot(dx, dy, dz);
      if (d > range || d < 1) continue;
      const ang = Math.acos(clamp((dx * dir.x + dy * dir.y + dz * dir.z) / d, -1, 1));
      if (ang > 0.55) continue;
      const s = d * (1 + ang * 3);
      if (s < bs) {
        bs = s;
        best = q;
      }
    }
    return best;
  }

  function updateNets(events) {
    for (let i = nets.length - 1; i >= 0; i--) {
      const n = nets[i];
      n.life -= DT;
      const target = n.targetId ? players.get(n.targetId) : null;
      if (target && target.alive && target.playing) {
        // Lead the target: steer at where it will be when the net gets there, not where it is.
        const sp = Math.hypot(n.vx, n.vz) || 1;
        const tvx = Math.sin(target.h) * target.speed + target.kx,
          tvz = -Math.cos(target.h) * target.speed + target.kz;
        const lead = Math.min(0.8, Math.hypot(target.x - n.x, target.z - n.z) / sp);
        const tx = target.x + tvx * lead - n.x,
          tz = target.z + tvz * lead - n.z;
        const mag = Math.hypot(tx, tz) || 1;
        let dx = n.vx / sp,
          dz = n.vz / sp;
        const k = Math.min(1, DT * 6);
        dx += (tx / mag - dx) * k;
        dz += (tz / mag - dz) * k;
        const m2 = Math.hypot(dx, dz) || 1;
        n.vx = (dx / m2) * sp;
        n.vz = (dz / m2) * sp;
        if (Math.abs(n.y - bodyAlt(target)) > 3) {
          const wantVy = (bodyAlt(target) - n.y) / Math.max(0.3, n.life);
          n.vy += (wantVy - n.vy) * Math.min(1, DT * 4);
        }
      }
      n.vy -= 6 * DT;
      if (env) {
        const w = env.wind(n.x, n.z);
        n.vx += w.x * NET_WIND * DT;
        n.vz += w.z * NET_WIND * DT;
      }
      const ox = n.x,
        oz = n.z;
      n.x += n.vx * DT;
      n.y += n.vy * DT;
      n.z += n.vz * DT;

      let hit = null;
      const thrower = players.get(n.owner);
      for (const q of players.values()) {
        if (q.id === n.owner || !q.alive || !q.playing) continue;
        if (mode.netHits && !mode.netHits(thrower, q)) continue;
        // A player driving a stolen boat is as big as the boat. The net spreads wide, so be generous.
        const reach = q.disguise ? Math.max(NET_REACH, q.disguise.len * 0.55) : NET_REACH;
        if (Math.abs(n.y - bodyAlt(q)) > (q.craft === 'plane' ? 6 : 3.5)) continue;
        // Swept test in the target's frame: both net and target can cover 5+ m a tick, so check the
        // closest approach of their relative motion, not just the target's end position.
        const qox = q.ox ?? q.x,
          qoz = q.oz ?? q.z;
        if (segDist(0, 0, ox - qox, oz - qoz, n.x - q.x, n.z - q.z) < reach) {
          hit = q;
          break;
        }
      }
      if (hit) {
        hit.netT = NET_SLOW_TIME;
        const owner = players.get(n.owner);
        events.push({ type: 'event', kind: 'nethit', id: n.id, by: n.owner, byName: owner ? owner.name || owner.id : '', target: hit.id, targetName: hit.name || hit.id, x: hit.x, z: hit.z });
        mode.onNetHit?.(hit, owner, events);
        nets.splice(i, 1);
      } else if (n.y < 0.45 || n.life <= 0 || (n.y < 4 && !world.isWater(n.x, n.z))) {
        events.push({ type: 'event', kind: 'netmiss', id: n.id, by: n.owner, x: n.x, z: n.z });
        nets.splice(i, 1);
      }
    }
  }

  function acquireTarget(p, f) {
    let best = null,
      bs = Infinity;
    for (const b of fleet.boats.values()) {
      if (!b.alive) continue;
      const dx = b.x - p.x,
        dz = b.z - p.z;
      const dist = Math.hypot(dx, dz);
      const d = dist - b.len * 0.3;
      if (d > 230) continue;
      const ang = Math.acos(clamp((dx * f.x + dz * f.z) / (dist || 1), -1, 1));
      if (ang > 0.38) continue;
      const s = d * (1 + ang * 3);
      if (s < bs) {
        bs = s;
        best = b;
      }
    }
    return best;
  }

  function award(p, b, now, events, rocketId) {
    const base = fleet.kill(b, now);
    let pts = 0;
    if (p) {
      p.combo = p.comboT > 0 ? p.combo + 1 : 1;
      p.comboT = 9;
      const mult = Math.min(4, 1 + (p.combo - 1) * 0.5);
      pts = Math.round(base * mult * (b.live ? 2 : 1));
      p.score += pts;
      p.kills = (p.kills || 0) + 1;
      if (mode.heat !== false) {
        p.heat = Math.min(5, p.heat + (b.kind === 'police' ? 1.5 : 0.75));
        p.heatT = 0;
      }
    }
    events.push({
      type: 'event',
      kind: 'kill',
      boatId: b.id,
      by: p ? p.id : '',
      x: b.x,
      z: b.z,
      pts,
      name: b.name,
      boatKind: b.kind,
      live: !!b.live,
      len: b.len,
      rocketId,
    });
    mode.onKill(p || null, b, events);
  }

  function updateHeat(p, events) {
    if (!p.playing || !p.alive) return;
    p.comboT -= DT;
    if (mode.heat === false) return;
    p.heatT += DT;
    if (p.heatT > 22 && p.heat > 0) {
      const before = p.heat;
      p.heat = Math.max(0, p.heat - 1);
      p.heatT = 12;
      if (before >= 1 && p.heat < 1) events.push({ type: 'event', kind: 'calm', by: p.id });
    }
  }

  function collide(p, now, events) {
    if (!p.alive || (p.ditchT || 0) > 0 || p.ditchHold) return;
    for (const b of fleet.boats.values()) {
      if (!b.alive) continue;
      const dx = p.x - b.x,
        dz = p.z - b.z;
      const d = Math.hypot(dx, dz);
      if (d > b.len) continue;
      const fx = Math.sin(b.h),
        fz = -Math.cos(b.h);
      const lf = dx * fx + dz * fz,
        lr = dx * -fz + dz * fx;
      if (Math.abs(lf) < b.len / 2 + 1 && Math.abs(lr) < b.beam / 2 + 1) {
        if (isPlane(p)) {
          const alt = p.alt || 0;
          const roof = b.kind === 'sail' ? Math.min(b.top, 6) : b.top;
          if (alt <= roof + 1.5) {
            p.health = 0;
            p.alive = false;
            p.speed = 0;
            p.playing = false;
            if (mode.id === 'dogfight') {
              teamRespawn(p, events, 'boat');
              return;
            }
            events.push({ type: 'event', kind: 'crash', by: p.id, x: p.x, y: alt, z: p.z, what: 'boat' });
            return;
          }
          continue;
        }
        if (mode.tryBoard?.(p, b, events)) return;
        const push = b.beam / 2 + 1.2 - Math.abs(lr);
        const s = Math.sign(lr) || 1;
        const nx = p.x + -fz * s * push,
          nz = p.z + fx * s * push;
        if (world.isWater(nx, nz)) {
          p.x = nx;
          p.z = nz;
        }
        const impact = Math.abs(p.speed) + b.speed;
        if (mode.policeRam && p.role === 'police' && p.playing && b.kind !== 'police' && Math.abs(p.speed) > 14 && (p.ramT || 0) <= 0) {
          // Police rams hurt whatever they hit, civilians included.
          p.ramT = 1;
          b.hp = Math.max(0, b.hp - 2);
          if (b.hp <= 0) award(p, b, now, events, null);
          else events.push({ type: 'event', kind: 'civram', by: p.id, byName: p.name || p.id, boatId: b.id, name: b.name, hp: b.hp, maxHp: b.maxHp, x: b.x, z: b.z });
        }
        if (b.kind === 'police' && p.hurtT > 1 && p.playing) {
          damage(p, 20);
          knock(p, -fz * s, fx * s, 22);
          events.push({ type: 'event', kind: 'ram', by: p.id, boatId: b.id, x: p.x, z: p.z, police: true });
          if (!p.alive) {
            if (mode.id === 'dogfight') teamRespawn(p, events, 'ram');
            else p.playing = false;
          }
        } else if (impact > 20 && p.hurtT > 1 && p.playing) {
          damage(p, 8);
          knock(p, -fz * s, fx * s, 10);
          events.push({ type: 'event', kind: 'ram', by: p.id, boatId: b.id, x: p.x, z: p.z, police: false });
          if (!p.alive) {
            if (mode.id === 'dogfight') teamRespawn(p, events, 'ram');
            else p.playing = false;
          }
        }
        p.speed *= 0.5;
      }
    }
  }

  function updateRockets(now, events) {
    for (let i = rockets.length - 1; i >= 0; i--) {
      const r = rockets[i];
      r.life -= DT;
      const tp = r.targetPid ? players.get(r.targetPid) : null;
      const target = tp && tp.alive && tp.playing ? tp : r.targetId ? fleet.get(r.targetId) : null;
      if (target && target.alive) {
        const tx = target.x - r.x,
          ty = (target === tp ? bodyAlt(target) : Math.min(target.top * 0.45, 6)) - r.y,
          tz = target.z - r.z;
        const mag = Math.hypot(tx, ty, tz) || 1;
        const sp = Math.hypot(r.vx, r.vy, r.vz) || 1;
        let dx = r.vx / sp,
          dy = r.vy / sp,
          dz = r.vz / sp;
        const k = Math.min(1, DT * 4);
        dx += (tx / mag - dx) * k;
        dy += (ty / mag - dy) * k;
        dz += (tz / mag - dz) * k;
        const m2 = Math.hypot(dx, dy, dz) || 1;
        r.vx = (dx / m2) * sp;
        r.vy = (dy / m2) * sp;
        r.vz = (dz / m2) * sp;
      } else r.vy -= (r.aa ? 1.2 : 6) * DT;
      if (env) {
        const w = env.wind(r.x, r.z);
        r.vx += w.x * ROCKET_WIND * DT;
        r.vz += w.z * ROCKET_WIND * DT;
      }
      const ox = r.x,
        oz = r.z;
      r.x += r.vx * DT;
      r.y += r.vy * DT;
      r.z += r.vz * DT;

      let done = false;
      const owner = players.get(r.owner);
      let ph = null;
      let direct = true;
      if (mode.rocketHitsPlayer)
        for (const q of players.values()) {
          if (q.id === r.owner || !q.alive || !q.playing) continue;
          if (!mode.rocketHitsPlayer(owner, q)) continue;
          const d = segDist(q.x, q.z, ox, oz, r.x, r.z);
          if (isPlane(q)) {
            if (Math.abs(r.y - (q.alt || 0)) > 5 || d > 7) continue;
            ph = q;
            direct = d < 2.4;
            break;
          }
          if (Math.abs(r.y - bodyAlt(q)) > 2.6 || d > 2.2) continue;
          ph = q;
          direct = true;
          break;
        }
      const covered = !ph && mode.coverHit?.(r, ox, oz, owner, events);
      const hit = ph || covered ? null : fleet.hitTest(r.x, r.y, r.z, 1.8);
      if (ph) {
        let plunged = false;
        const craft = isPlane(ph) ? 'plane' : 'paddle';
        if (isPlane(ph)) {
          const falling = ph.plunge || (ph.ditchT || 0) > 0 || ph.ditchHold;
          if (hurtPlane(ph, direct) && !falling) {
            ph.plunge = 1;
            ph.alive = true;
            ph.playing = true;
            plunged = true;
            mode.onPlaneDown?.(ph, owner, events);
          }
        } else {
          damage(ph, mode.rocketDamage?.(owner, ph) ?? 45);
          if (!ph.alive && mode.id === 'dogfight') {
            mode.onPlaneDown?.(ph, owner, events);
            teamRespawn(ph, events, 'board');
          }
        }
        knock(ph, r.vx, r.vz, 18);
        events.push({ type: 'event', kind: 'hit', rocketId: r.id, by: r.owner, x: r.x, y: r.y, z: r.z });
        events.push({
          type: 'event',
          kind: 'phit',
          by: r.owner,
          byName: owner ? owner.name || owner.id : '',
          target: ph.id,
          targetName: ph.name || ph.id,
          dead: !ph.alive && !plunged,
          plunge: plunged,
          hp: Math.round(ph.health),
          craft,
          x: ph.x,
          y: r.y,
          z: ph.z,
        });
        if (!ph.alive) {
          ph.playing = false;
          ph.ditchT = 0;
          ph.ditchHold = 0;
        }
        mode.onPlayerHit?.(ph, owner, events);
        done = true;
      } else if (covered) {
        done = true;
      } else if (hit) {
        if (fleet.hurt(hit.b, hit.direct)) award(owner, hit.b, now, events, r.id);
        else events.push({ type: 'event', kind: 'hit', rocketId: r.id, by: r.owner, x: r.x, y: r.y, z: r.z });
        done = true;
      } else if (r.y < world.heightAt(r.x, r.z) && !world.isWater(r.x, r.z)) {
        events.push({ type: 'event', kind: 'hit', rocketId: r.id, by: r.owner, x: r.x, y: r.y, z: r.z, ground: true });
        done = true;
      } else if (r.y < 0 || r.life <= 0) {
        events.push({ type: 'event', kind: 'splash', rocketId: r.id, by: r.owner, x: r.x, z: r.z, range: r.life <= 0 && !r.aa });
        done = true;
      }
      if (done) rockets.splice(i, 1);
    }
  }

  function tick(now) {
    if (!world || !fleet) return;
    const events = pending.splice(0);
    const list = [...players.values()];
    for (const p of list) {
      p.ox = p.x; // where this tick started, for the nets' swept test
      p.oz = p.z;
      const inputs = takeInputs(p, now);
      let shore = false;
      for (const inp of inputs) {
        p.aimYaw = inp.aimYaw || 0;
        p.aimPitch = inp.aimPitch || 0;
        const bonk = stepPlayer(p, DT, inp, world, env);
        if (bonk === 'crash') {
          if (mode.id === 'dogfight') teamRespawn(p, events, 'land');
          else {
            p.playing = false;
            events.push({ type: 'event', kind: 'crash', by: p.id, x: p.x, y: p.alt || 0, z: p.z, what: 'ground' });
          }
        } else if (bonk === 'splash') {
          events.push({ type: 'event', kind: 'ditch', by: p.id, x: p.x, z: p.z, board: false });
        } else if (bonk === 'board' && isPlane(p)) {
          dropToBoard(p, events);
        } else if (bonk > 18 && p.alive) {
          damage(p, Math.min(30, bonk * 0.4));
          shore = true;
          if (!p.alive) {
            if (mode.id === 'dogfight') teamRespawn(p, events, 'shore');
            else p.playing = false;
          }
        }
        tryFire(p, inp, events);
        tryNet(p, inp, events);
        // The action key (steal / bail) fires once per press, not every tick it's held.
        if (inp.act && !p.prevAct && p.alive && p.playing) mode.onAct?.(p, events);
        p.prevAct = !!inp.act;
      }
      if (p.netCool > 0) p.netCool = Math.max(0, p.netCool - DT);
      if (p.ramT > 0) p.ramT -= DT;
      if (p.bailT > 0) p.bailT = Math.max(0, p.bailT - DT);
      if (shore && now - (p.lastShore || 0) > 1400) {
        p.lastShore = now;
        events.push({ type: 'event', kind: 'shore', by: p.id });
      }
      updateHeat(p, events);
    }
    fleet.applyLive(getVessels(), now);
    fleet.update(DT, list, now, events);
    for (const p of list) collide(p, now, events);
    updateRockets(now, events);
    updateNets(events);
    mode.tick(now, events);
    tickN++;
    broadcastSnap();
    if (events.length) broadcastEvents(events);
  }

  return {
    setWays,
    setWeather,
    addClient,
    tick,
    get mode() {
      return mode.id;
    },
    get phase() {
      return phase;
    },
    get ready() {
      return !!world;
    },
  };
}

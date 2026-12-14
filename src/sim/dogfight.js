// Dog fight. Everyone spawns in a Galeb G-4, on the smaller of the red and blue teams.
// Jets damage enemy jets the way rockets damage boats. A water landing ditches you onto a
// board; from there you can shoot up at enemy jets, and hide in a boat with E or by ramming it.
import { bearing, toWorld } from '../geo.js';
import { SPEED } from './boatdata.js';
import { disguiseFor, isPlane, SMUGGLER } from './step.js';

const AA_RANGE = 700;
const WRECK_CAP = 16;
const WIN_KILLS = 10;
// 42°26'25.1"N 18°33'18.6"E and 42°25'42.7"N 18°38'16.1"E
const BLUE_LL = [42 + 26 / 60 + 25.1 / 3600, 18 + 33 / 60 + 18.6 / 3600];
const RED_LL = [42 + 25 / 60 + 42.7 / 3600, 18 + 38 / 60 + 16.1 / 3600];

export function createDogfightMode(ctx) {
  const covers = new Map(); // player id -> stolen boat record
  const wrecks = [];
  const scores = { red: 0, blue: 0 };
  let winner = '';

  function pilots() {
    return ctx.players().filter((p) => p.joined);
  }

  function takeBoat(p, b, events) {
    const fleet = ctx.fleet();
    if (!fleet || !b?.alive || p.disguise || isPlane(p)) return false;
    fleet.steal(b);
    covers.set(p.id, {
      id: b.id,
      kind: b.kind,
      name: b.name,
      live: !!b.live,
      len: b.len,
      beam: b.beam,
      top: b.top,
      maxHp: b.maxHp,
      hp: b.hp,
      age: b.age || 0,
    });
    p.disguise = disguiseFor(b.kind, b.len, b.beam, SPEED[b.kind] || 8);
    p.x = b.x;
    p.z = b.z;
    p.h = b.h;
    p.speed = b.speed;
    p.kx = 0;
    p.kz = 0;
    events.push({ type: 'event', kind: 'boarded', to: p.id, name: b.name });
    return true;
  }

  function nearestBoat(p) {
    const fleet = ctx.fleet();
    if (!fleet) return null;
    let best = null;
    let bd = Infinity;
    for (const b of fleet.boats.values()) {
      if (!b.alive) continue;
      const dx = p.x - b.x;
      const dz = p.z - b.z;
      const fx = Math.sin(b.h);
      const fz = -Math.cos(b.h);
      const gap = Math.max(Math.abs(dx * fx + dz * fz) - b.len / 2, Math.abs(dx * -fz + dz * fx) - b.beam / 2, 0);
      if (gap < SMUGGLER.stealRange && gap < bd) {
        bd = gap;
        best = b;
      }
    }
    return best;
  }

  function bail(p, events) {
    const c = covers.get(p.id);
    covers.delete(p.id);
    p.disguise = null;
    p.bailT = 1.2;
    const fleet = ctx.fleet();
    const b = c && fleet ? fleet.release(c.id, p.x, p.z, p.h, Math.max(0, p.speed)) : null;
    if (b) {
      b.hp = c.hp;
      b.maxHp = c.maxHp;
      const world = ctx.world();
      const side = b.beam / 2 + 4;
      const nx = p.x + Math.cos(p.h) * side;
      const nz = p.z + Math.sin(p.h) * side;
      if (!world || world.isWater(nx, nz)) {
        p.x = nx;
        p.z = nz;
      }
    }
    p.speed = 0;
    events.push({ type: 'event', kind: 'bailboard', to: p.id, name: b ? b.name : '' });
  }

  function dropCover(p) {
    const c = covers.get(p.id);
    if (!c) return null;
    covers.delete(p.id);
    p.disguise = null;
    const fleet = ctx.fleet();
    if (fleet?.stolen) fleet.stolen.delete(c.id);
    return c;
  }

  function eject(p, c, events, x, z) {
    events.push({ type: 'event', kind: 'eject', to: p.id, name: c?.name || 'boat', x, z, respawn: true });
    ctx.respawn?.(p);
  }

  function fakeBoat(s, c) {
    return {
      id: c.id,
      x: s.x,
      z: s.z,
      h: s.h,
      hp: Math.max(1, c.hp),
      maxHp: c.maxHp,
      alive: true,
      kind: c.kind,
      name: c.name,
      live: c.live,
      len: c.len,
      beam: c.beam,
      speed: Math.max(0, s.speed),
      top: c.top,
      age: c.age,
      owner: '',
      sinkT: 0,
    };
  }

  return {
    id: 'dogfight',
    name: 'Dog fight (Galeb G4)',
    heat: false,
    aaRange: AA_RANGE,

    reset() {
      covers.clear();
      wrecks.length = 0;
      scores.red = 0;
      scores.blue = 0;
      winner = '';
    },

    // Line abreast on the team's spot, 50 m apart, every nose aimed at the other team.
    spawnFor(p) {
      const world = ctx.world();
      const mine = p.team === 'blue' ? BLUE_LL : RED_LL;
      const other = p.team === 'blue' ? RED_LL : BLUE_LL;
      let base = toWorld(mine[0], mine[1]);
      const enemy = toWorld(other[0], other[1]);
      if (world && !world.isWater(base.x, base.z)) {
        const w = world.nearestWater(base.x, base.z, 8, 60);
        if (w) base = w;
      }
      const h = bearing(base.x, base.z, enemy.x, enemy.z);
      const index = pilots().filter((q) => q !== p && q.team === p.team).length;
      const rx = Math.cos(h);
      const rz = Math.sin(h);
      let x = base.x + rx * index * 50;
      let z = base.z + rz * index * 50;
      if (world && !world.isWater(x, z)) {
        const w = world.nearestWater(x, z, 6, 30);
        if (w) {
          x = w.x;
          z = w.z;
        }
      }
      return { x, z, h };
    },

    // Enemy jets, and a person on a board under an enemy jet. A teammate is never a target.
    // A jet that is already falling, or a pilot hidden in a boat, is not a person-target.
    rocketHitsPlayer(owner, q) {
      if (!owner || !q || !q.team || owner.team === q.team || q.disguise) return false;
      if (q.plunge || (q.ditchT || 0) > 0 || q.ditchHold) return false;
      if (isPlane(q)) return true;
      return isPlane(owner);
    },

    rocketDamage(_owner, q) {
      return isPlane(q) ? 0 : 100;
    },

    canNet: (p) => !isPlane(p),

    netHits(owner, q) {
      return !!owner && !!q && owner.team !== q.team && !isPlane(q) && !q.disguise;
    },

    onAct(p, events) {
      if (isPlane(p) || (p.ditchT || 0) > 0 || p.ditchHold) return;
      if (p.disguise) bail(p, events);
      else if (!takeBoat(p, nearestBoat(p), events)) events.push({ type: 'event', kind: 'noboard', to: p.id });
    },

    // Ram the hull and you climb aboard instead of bouncing off it.
    tryBoard(p, b, events) {
      if (isPlane(p) || p.disguise || (p.bailT || 0) > 0 || !b?.alive) return false;
      return takeBoat(p, b, events);
    },

    // A rocket that misses the person can still hit the boat they are hiding in.
    coverHit(r, ox, oz, owner, events) {
      for (const [pid, c] of covers) {
        if (owner && owner.id === pid) continue;
        const p = ctx.players().find((q) => q.id === pid);
        if (!p || !p.alive || !p.disguise) continue;
        if (r.y > (c.top || 4) + 2.5) continue;
        const dx = r.x - p.x;
        const dz = r.z - p.z;
        if (dx * dx + dz * dz > (c.len * 0.7 + 4) ** 2 && segDist(p.x, p.z, ox, oz, r.x, r.z) > c.len * 0.55 + 2) continue;
        const fx = Math.sin(p.h);
        const fz = -Math.cos(p.h);
        const lf = dx * fx + dz * fz;
        const lr = dx * -fz + dz * fx;
        if (Math.abs(lf) > c.len / 2 + 1.8 || Math.abs(lr) > c.beam / 2 + 1.8) continue;
        const direct = Math.abs(lf) <= c.len * 0.15 + 0.4;
        c.hp = Math.max(0, c.hp - (direct ? 3 : 2));
        if (c.hp <= 0) {
          const sunk = dropCover(p);
          events.push({ type: 'event', kind: 'hit', rocketId: r.id, by: r.owner, x: r.x, y: r.y, z: r.z });
          eject(p, sunk, events, r.x, r.z);
        } else {
          events.push({ type: 'event', kind: 'hit', rocketId: r.id, by: r.owner, x: r.x, y: r.y, z: r.z });
        }
        return true;
      }
      return false;
    },

    // A shoot-down or a pilot destroyed on a board. First team to 10 ends the match.
    onPlaneDown(victim, owner, events) {
      if (winner || !owner || !owner.team || owner.team === victim.team) return;
      scores[owner.team] += 1;
      owner.kills = (owner.kills || 0) + 1;
      owner.score = (owner.score || 0) + 1000;
      if (scores[owner.team] >= WIN_KILLS) winner = owner.team;
      events.push({
        type: 'event',
        kind: 'dfkill',
        by: owner.id,
        byName: owner.name || owner.id,
        target: victim.id,
        targetName: victim.name || victim.id,
        team: owner.team,
        red: scores.red,
        blue: scores.blue,
        winner,
      });
    },

    addWreck(w) {
      wrecks.push(w);
      if (wrecks.length > WRECK_CAP) wrecks.shift();
    },

    onLeave(p) {
      const c = covers.get(p.id);
      if (!c) return;
      covers.delete(p.id);
      p.disguise = null;
      ctx.fleet()?.release(c.id, p.x, p.z, p.h, 0);
    },

    tick() {},
    onKill() {},

    snapshot() {
      return {
        id: 'dogfight',
        name: 'Dog fight (Galeb G4)',
        red: scores.red,
        blue: scores.blue,
        goal: WIN_KILLS,
        winner,
        wrecks: wrecks.map((w) => ({
          id: w.id,
          x: w.x,
          y: w.y,
          z: w.z,
          qx: w.qx,
          qy: w.qy,
          qz: w.qz,
          qw: w.qw,
          team: w.team,
        })),
        roster: pilots().map((p) => ({
          id: p.id,
          name: p.name || p.id,
          team: p.team || '',
          kills: p.kills || 0,
          alive: !!p.alive,
        })),
      };
    },

    viewFor(viewer, base) {
      const hidden = [];
      const fakes = [];
      for (const s of base.players) {
        if (!s.disguise || s.id === viewer.id) continue;
        const c = covers.get(s.id);
        if (!c) continue;
        hidden.push(s.id);
        fakes.push(fakeBoat(s, c));
      }
      if (!hidden.length) return base;
      const skip = new Set(hidden);
      return { ...base, players: base.players.filter((p) => !skip.has(p.id)), boats: base.boats.concat(fakes) };
    },
  };
}

function segDist(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const L2 = dx * dx + dz * dz;
  const t = L2 ? Math.min(1, Math.max(0, ((px - ax) * dx + (pz - az) * dz) / L2)) : 0;
  const x = ax + dx * t - px;
  const z = az + dz * t - pz;
  return Math.hypot(x, z);
}

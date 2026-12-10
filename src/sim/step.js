// Player movement, shared by the browser (prediction) and the server (authority).
// Same rules as the old Player.update, without a Three.js mesh.
import { clamp, toWorld, PLACES, bearing } from '../geo.js';

export const MAG = 4;
export const MAX_BOOST = 110;
export const STEP = 0.05;
// Fishing net: thrown at other surfers, slows whoever it wraps.
export const NET_COOLDOWN = 30; // seconds between throws
export const NET_SLOW_TIME = 4; // seconds a netted surfer stays slowed
export const NET_SLOW_MUL = 0.35; // top-speed multiplier while netted (no boost at all)
export const NET_SPEED = 90; // m/s
export const NET_LIFE = 1.1; // s, so ~100 m of reach

// Smuggler Run tuning. Speeds in m/s, burn rates in tank fractions per second.
export const SMUGGLER = {
  cruise: 38, // police surf cruises at 30
  boostTop: 125, // police boost tops out at MAX_BOOST (110)
  boostDrain: 0.1, // boost meter lasts longer than the police's 0.15
  dryTop: 6, // out of fuel: paddling
  burnBoost: 1 / 45, // a full tank is 45 s of pure boost...
  burnCruise: 1 / 150, // ...or 2.5 min at cruise
  burnIdle: 1 / 900,
  rocketCool: 6, // seconds between bazooka shots
  stealRange: 8, // metres from a hull to steal it
};

/** How a stolen boat drives: top speed and turn rate from its kind and length. */
export function disguiseFor(kind, len, beam, speedOf) {
  return { kind, len, beam, top: Math.max(8, speedOf * 1.6), turn: Math.max(0.18, Math.min(1.4, 14 / len)) };
}

export const EMPTY_INPUT = { up: false, down: false, left: false, right: false, boost: false, fire: false, net: false, act: false, aimYaw: 0 };

export function freshPlayer(x = 0, z = 0, h = 0) {
  return {
    x,
    z,
    h,
    y: 0,
    speed: 0,
    kx: 0,
    kz: 0,
    boost: 1,
    health: 100,
    ammo: MAG,
    reload: 0,
    cool: 0,
    lean: 0,
    hurtT: 99,
    alive: true,
    airT: 0,
    aimYaw: 0,
    boosting: false,
    playing: false,
    score: 0,
    combo: 0,
    comboT: 0,
    heat: 0,
    heatT: 0,
    kills: 0,
    goals: 0,
    netT: 0,
    netCool: 0,
    role: '',
    fuel: 1,
    disguise: null,
    spawnN: 0,
  };
}

/** returns impact speed if we hit the shore. `env.wind(x, z)` -> { x, z } m/s drift (see sim/weather.js playWind). */
export function stepPlayer(p, dt, input, world, env) {
  const inp = input || EMPTY_INPUT;
  let bonk = 0;
  const netted = (p.netT || 0) > 0;
  if (netted) p.netT = Math.max(0, p.netT - dt);
  if (p.alive) {
    // Smuggler Run: the smuggler is quicker on the surf but burns fuel; in a stolen boat he
    // moves like that boat. Everyone else drives the standard jet surf.
    const sm = p.role === 'smuggler';
    const dis = sm ? p.disguise : null;
    const dry = sm && !dis && (p.fuel ?? 1) <= 0;
    const boosting = !!(inp.boost && !inp.down && p.boost > 0.02 && !netted && !dis && !dry);
    p.boosting = boosting;
    const cruise = dis ? dis.top : dry ? SMUGGLER.dryTop : sm ? SMUGGLER.cruise : 30;
    const top = boosting ? (sm ? SMUGGLER.boostTop : MAX_BOOST) : cruise;
    const maxS = top * (netted ? NET_SLOW_MUL : 1);
    // Throttle and boost only push up to the current cap. (They used to keep pushing past it, faster
    // than the cap pulled back, so boost overshot to ~240 m/s and holding W never stopped gaining.)
    if (boosting) {
      if (p.speed < maxS) p.speed = Math.min(maxS, p.speed + (p.speed < 30 ? 60 : 38) * dt);
    } else if (inp.up) {
      if (p.speed < maxS) p.speed = Math.min(maxS, p.speed + (dis ? 7 : 20) * dt);
    } else p.speed -= Math.sign(p.speed) * Math.min(Math.abs(p.speed), (dis ? 2.5 : 7) * dt);
    if (inp.down) p.speed -= (dis ? 10 : 45) * dt;
    // A net drags you down hard, even from full boost.
    if (p.speed > maxS) p.speed -= Math.min(p.speed - maxS, (netted ? 70 : 14) * dt);
    p.speed = Math.max(p.speed, dis ? -3 : -7);
    const drain = sm ? SMUGGLER.boostDrain : 0.15;
    p.boost = boosting ? Math.max(0, p.boost - dt * drain) : Math.min(1, p.boost + dt * (p.speed > 35 ? 0.06 : 0.16));
    if (sm && !dis && !dry) p.fuel = Math.max(0, (p.fuel ?? 1) - dt * (boosting ? SMUGGLER.burnBoost : inp.up ? SMUGGLER.burnCruise : SMUGGLER.burnIdle));
    const steer = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
    let turnRate = 2.1 - Math.min(1, Math.abs(p.speed) / 90) * 1.1;
    if (dis) turnRate = Math.min(turnRate, dis.turn);
    p.h += steer * turnRate * dt * (p.speed < -0.5 ? -1 : 1);
    p.lean += (-steer * Math.min(1, Math.abs(p.speed) / 22) * 0.45 - p.lean) * Math.min(1, dt * 6);
    p.cool -= dt;
    if (p.reload > 0) {
      p.reload -= dt;
      if (p.reload <= 0) p.ammo = MAG;
    }
    p.hurtT += dt;
    // The smuggler doesn't heal: every net and ram the police land should count.
    if (p.hurtT > 5 && p.role !== 'smuggler') p.health = Math.min(100, p.health + dt * 3);
  } else {
    p.boosting = false;
    p.speed *= 1 - Math.min(1, dt * 1.5);
  }
  const k = Math.exp(-dt * 2.2);
  p.kx *= k;
  p.kz *= k;
  const f = { x: Math.sin(p.h), z: -Math.cos(p.h) };
  let nx, nz;
  if (env?.wind && p.alive) {
    // Wind pushes the surfer sideways like the knock does; it never feeds into speed.
    const w = env.wind(p.x, p.z);
    nx = p.x + (f.x * p.speed + p.kx + w.x) * dt;
    nz = p.z + (f.z * p.speed + p.kz + w.z) * dt;
  } else {
    nx = p.x + (f.x * p.speed + p.kx) * dt;
    nz = p.z + (f.z * p.speed + p.kz) * dt;
  }
  if (world.isWater(nx, nz)) {
    p.x = nx;
    p.z = nz;
  } else if (world.isWater(nx, p.z)) {
    p.x = nx;
    p.speed *= 1 - dt * 3;
  } else if (world.isWater(p.x, nz)) {
    p.z = nz;
    p.speed *= 1 - dt * 3;
  } else {
    bonk = Math.abs(p.speed);
    p.speed *= -0.3;
    p.kx = p.kz = 0;
  }
  return bonk;
}

export function damage(p, n) {
  if (!p.alive) return;
  p.health = Math.max(0, p.health - n);
  p.hurtT = 0;
  if (p.health <= 0) p.alive = false;
}

export function knock(p, dx, dz, power) {
  const d = Math.hypot(dx, dz) || 1;
  p.kx += (dx / d) * power;
  p.kz += (dz / d) * power;
}

// Bazooka muzzle in world metres. Local offset matches models.js (baz at the shoulder, tube tip at z=-0.85).
export function muzzle(p) {
  const aim = clamp(p.aimYaw || 0, -1.4, 1.4);
  const lx = 0.24 + Math.sin(aim) * 0.85;
  const lz = -0.1 - Math.cos(aim) * 0.85;
  const yaw = -p.h;
  const c = Math.cos(yaw),
    s = Math.sin(yaw);
  return { x: p.x + c * lx + s * lz, y: 1.7, z: p.z - s * lx + c * lz };
}

export function spawnPose(world, slot = 0) {
  const p = toWorld(...PLACES.spawn);
  const w = world.nearestWater(p.x, p.z, 60) || world.randomWaterPoint(80);
  let h = -0.6;
  const ka = toWorld(...PLACES.kamenari);
  const a = world.nearestWater(ka.x, ka.z, 25, 50);
  if (a) h = bearing(w.x, w.z, a.x, a.z);
  const off = slot * 7;
  let x = w.x + Math.cos(h) * off;
  let z = w.z + Math.sin(h) * off;
  if (!world.isWater(x, z)) {
    x = w.x;
    z = w.z;
  }
  return { x, z, h };
}

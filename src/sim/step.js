// Player movement, shared by the browser (prediction) and the server (authority).
// Same rules as the old Player.update, without a Three.js mesh.
import { clamp, toWorld, PLACES, bearing } from '../geo.js';
import { hitsForLength } from './boatdata.js';

export const MAG = 4;
export const MAX_BOOST = 110;
export const STEP = 0.05;
// Fishing net: thrown at other surfers, slows whoever it wraps.
export const NET_COOLDOWN = 30; // seconds between throws
export const NET_SLOW_TIME = 4; // seconds a netted surfer stays slowed
export const NET_SLOW_MUL = 0.35; // top-speed multiplier while netted (no boost at all)
export const NET_SPEED = 110; // m/s, plus the thrower's own speed
export const NET_LIFE = 1.3; // s, so ~140 m of reach from a standstill

// Smuggler Run tuning. Speeds in m/s, burn rates in tank fractions per second.
export const SMUGGLER = {
  cruise: 38, // police surf cruises at 30
  boostTop: 125, // police boost tops out at MAX_BOOST (110)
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

export const EMPTY_INPUT = { up: false, down: false, left: false, right: false, boost: false, fire: false, net: false, act: false, aimYaw: 0, aimPitch: 0, rudderL: false, rudderR: false, pitchUp: false, pitchDown: false };

// F-16 stand-in. Speeds are arcade: fast for the bay, not a real jet.
// Stall is the real part: lift goes with speed squared, a climb spends that speed, and
// below stall the nose drops, and the weight the wings are not holding accelerates
// downward. The longer the stall lasts, the faster you fall. You cannot hover.
export const PLANE = {
  top: 100, // m/s, ~360 km/h
  accel: 32,
  brake: 52,
  coast: 4, // m/s² with the throttle closed. A ~25° glide balances this against gravity.
  grav: 9.81,
  stall: 28, // m/s, ~100 km/h. Wings stop holding the jet up.
  stallWarn: 36, // m/s, ~130 km/h. Horn before the break. Scales up with bank.
  stallMoment: 2.4, // rad/s nose-down at a full stop. Fades once the nose is down enough to recover.
  stallFall: 48, // m/s. A deep stall accelerates toward this extra sink, it does not drop at one speed.
  minCosBank: 0.35, // load-factor cap so a knife-edge doesn't demand infinite speed
  rudder: 0.5, // rad/s, Q/E yaws the nose. A/D and the arrows only roll.
  axisRate: 1.75, // rad/s, roll and pitch share this so left/right matches up/down
  steerEase: 0.4, // seconds for stick input to build or fade
  spawnAlt: 55,
  spawnSpeed: 42,
  belly: 1.5, // metres of fuselage under the origin; touching the surface crashes
  hullLen: 15, // same hit count as a 15 m boat: two direct rockets
  ditchAlt: -0.85, // group origin; fuselage centre sits on the water, so the jet is half under
};

export function isPlane(p) {
  return p?.craft === 'plane';
}

// Body axes: +X right wing, +Y canopy (opposite the belly), −Z nose.
function qRotate(q, x, y, z) {
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  return {
    x: x + q.w * tx + (q.y * tz - q.z * ty),
    y: y + q.w * ty + (q.z * tx - q.x * tz),
    z: z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

function qMul(a, b) {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

function qNormalize(q) {
  const n = Math.hypot(q.x, q.y, q.z, q.w) || 1;
  q.x /= n;
  q.y /= n;
  q.z /= n;
  q.w /= n;
  if (q.w < 0) {
    q.x = -q.x;
    q.y = -q.y;
    q.z = -q.z;
    q.w = -q.w;
  }
  return q;
}

export function planeQuat(p) {
  return { x: p.qx || 0, y: p.qy || 0, z: p.qz || 0, w: p.qw == null ? 1 : p.qw };
}

/** Nose, canopy-up, and right wing, in world axes. */
export function planeBasis(p) {
  const q = planeQuat(p);
  return {
    nose: qRotate(q, 0, 0, -1),
    up: qRotate(q, 0, 1, 0),
    right: qRotate(q, 1, 0, 0),
  };
}

export function orientPlane(p, h) {
  const a = -h * 0.5;
  p.qx = 0;
  p.qy = Math.sin(a);
  p.qz = 0;
  p.qw = Math.cos(a);
  p.h = h;
  p.pitch = 0;
  p.roll = 0;
}

function applyBodyRate(p, wx, wy, wz, dt) {
  const q = planeQuat(p);
  const mag = Math.hypot(wx, wy, wz);
  const ang = mag * dt;
  const s = ang < 1e-8 ? 0 : Math.sin(ang * 0.5) / mag;
  const dq = { x: wx * s, y: wy * s, z: wz * s, w: Math.cos(ang * 0.5) };
  const n = qNormalize(qMul(q, dq));
  p.qx = n.x;
  p.qy = n.y;
  p.qz = n.z;
  p.qw = n.w;
}

export function freshPlayer(x = 0, z = 0, h = 0) {
  return {
    x,
    z,
    h,
    y: 0,
    alt: 0,
    pitch: 0,
    roll: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    rollV: 0,
    yawV: 0,
    turnV: 0,
    pitchV: 0,
    fallV: 0, // m/s, extra vertical speed while the wings are not holding the weight. Negative is down.
    craft: 'paddle',
    speed: 0,
    kx: 0,
    kz: 0,
    health: 100,
    ammo: MAG,
    reload: 0,
    cool: 0,
    lean: 0,
    hurtT: 99,
    alive: true,
    airT: 0,
    aimYaw: 0,
    aimPitch: 0,
    ditchT: 0,
    ditchHold: 0,
    ditchX: 0,
    ditchZ: 0,
    ditchH: 0,
    plunge: 0,
    team: '',
    hull: 0,
    hullMax: 0,
    bailT: 0,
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

/** Sea level over water, terrain height over land. A jet dies on either. */
export function surfaceY(world, x, z) {
  if (!world) return 0;
  if (world.isWater(x, z)) return 0;
  return world.heightAt(x, z);
}

function tickWeapons(p, dt) {
  p.cool -= dt;
  if (p.reload > 0) {
    p.reload -= dt;
    if (p.reload <= 0) p.ammo = MAG;
  }
  p.hurtT += dt;
  // A jet's hull doesn't knit itself back together. Boards still do.
  if (p.hurtT > 5 && p.role !== 'smuggler' && !isPlane(p)) p.health = Math.min(100, p.health + dt * 3);
}

// How the wings are doing right now. `state` is 'fly', 'warn', or 'stall'.
// Bank raises the stall the way a level turn does: Vs = Vs0 / sqrt(cos bank). Pitch is not bank.
export function planeAero(p) {
  const b = planeBasis(p);
  const cosBank = Math.sqrt(Math.max(0, 1 - b.right.y * b.right.y));
  const load = 1 / Math.max(PLANE.minCosBank, cosBank);
  const vs = PLANE.stall * Math.sqrt(load);
  const warn = vs * (PLANE.stallWarn / PLANE.stall);
  const speed = Math.max(0, p.speed || 0);
  const lift = Math.min(1, (speed / vs) ** 2);
  const state = lift < 1 ? 'stall' : speed < warn ? 'warn' : 'fly';
  return { vs, warn, speed, lift, state, load };
}

// Nose-down rate (body pitch, rad/s) while slow. Upright, negative pitch drops the nose;
// inverted, the canopy points at the ground, so the sign flips. It eases off once the
// nose is already down far enough for the dive to pay back the lost speed.
function stallPitch(aero, b) {
  if (aero.speed >= aero.warn) return 0;
  const stalled = aero.speed < aero.vs;
  const urge = stalled ? 1 - aero.speed / aero.vs : 0;
  // Near the horn, a small sag. In a deep stall, a steep nose-down so airspeed comes back.
  const glide = stalled ? -0.45 - 0.5 * urge : -0.22;
  if (b.nose.y <= glide) return 0;
  const room = clamp((b.nose.y - glide) / (1 - glide), 0, 1);
  const mag = stalled ? 0.55 + urge * (PLANE.stallMoment - 0.55) : 0.4 * ((aero.warn - aero.speed) / (aero.warn - aero.vs)) ** 2;
  const arm = Math.max(0.35, Math.abs(b.up.y));
  const sign = b.up.y >= 0 ? -1 : 1;
  return clamp((sign * mag * (0.35 + 0.65 * room)) / arm, -PLANE.stallMoment, PLANE.stallMoment);
}

// Pitch a direction up (positive ang) in the vertical plane that contains it.
export function liftDir(dir, ang) {
  if (!ang) return dir;
  const horiz = Math.hypot(dir.x, dir.z);
  const pitch = Math.atan2(dir.y, horiz || 1e-6) + ang;
  const sp = Math.sin(pitch);
  const cp = Math.cos(pitch);
  if (horiz < 1e-4) return { x: 0, y: sp >= 0 ? 1 : -1, z: 0 };
  return { x: (dir.x / horiz) * cp, y: sp, z: (dir.z / horiz) * cp };
}

// Nose direction. On a jet, aimYaw yaws off the nose and aimPitch is the small
// reticle lift (the circle sits above the airframe; the rocket goes through it).
// On a board, aimPitch is how far above the horizon the bazooka is pointed.
export function noseDir(p) {
  const aim = clamp(p.aimYaw || 0, -1.4, 1.4);
  if (isPlane(p)) {
    const b = planeBasis(p);
    const c = Math.cos(aim);
    const s = Math.sin(aim);
    const dir = {
      x: b.nose.x * c + b.right.x * s,
      y: b.nose.y * c + b.right.y * s,
      z: b.nose.z * c + b.right.z * s,
    };
    return liftDir(dir, clamp(p.aimPitch || 0, 0, 0.2));
  }
  const pitch = clamp(p.aimPitch || 0, -0.45, 1.2);
  const h = p.h + aim;
  const cp = Math.cos(pitch);
  return { x: Math.sin(h) * cp, y: Math.sin(pitch), z: -Math.cos(h) * cp };
}

export function planeMaxHp() {
  return hitsForLength(PLANE.hullLen) * 3;
}

/** One rocket against a jet: 3 hull on the fuselage, 2 on a wing, same as a boat. Health stays 0–100 for the HUD. The pilot stays alive: a finished hull is a plunge, not a death. */
export function hurtPlane(p, direct) {
  if ((p.hullMax && p.hull <= 0) || p.plunge) return false;
  const max = p.hullMax || planeMaxHp();
  p.hullMax = max;
  if (!(p.hull > 0)) p.hull = max;
  p.hull = Math.max(0, p.hull - (direct ? 3 : 2));
  p.health = p.hull <= 0 ? 0 : Math.round((p.hull / max) * 100);
  p.hurtT = 0;
  return p.hull <= 0;
}

function levelQuat(h) {
  const a = -h * 0.5;
  return { x: 0, y: Math.sin(a), z: 0, w: Math.cos(a) };
}

function qSlerp(a, b, t) {
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  const bb = dot < 0 ? { x: -b.x, y: -b.y, z: -b.z, w: -b.w } : b;
  if (dot < 0) dot = -dot;
  if (dot > 0.9995) return qNormalize({ x: a.x + (bb.x - a.x) * t, y: a.y + (bb.y - a.y) * t, z: a.z + (bb.z - a.z) * t, w: a.w + (bb.w - a.w) * t });
  const th = Math.acos(clamp(dot, -1, 1));
  const s = Math.sin(th);
  const w1 = Math.sin((1 - t) * th) / s;
  const w2 = Math.sin(t * th) / s;
  return { x: a.x * w1 + bb.x * w2, y: a.y * w1 + bb.y * w2, z: a.z * w1 + bb.z * w2, w: a.w * w1 + bb.w * w2 };
}

function syncAirAngles(p) {
  const nose = planeBasis(p).nose;
  p.h = Math.atan2(nose.x, -nose.z);
  p.pitch = Math.atan2(nose.y, Math.hypot(nose.x, nose.z) || 1e-6);
}

function parkDitch(p) {
  orientPlane(p, p.ditchH || 0);
  p.alt = PLANE.ditchAlt;
  p.x = p.ditchX;
  p.z = p.ditchZ;
  p.speed = 0;
  p.kx = 0;
  p.kz = 0;
}

function beginDitch(p) {
  const nose = planeBasis(p).nose;
  p.ditchH = Math.atan2(nose.x, -nose.z);
  p.ditchX = p.x;
  p.ditchZ = p.z;
  p.ditchT = 3;
  p.ditchHold = 0;
  p.speed = 0;
  p.kx = 0;
  p.kz = 0;
  p.rollV = 0;
  p.yawV = 0;
  p.pitchV = 0;
  p.plunge = 0;
}

// Flatten onto the water and sit half under it. 'splash' the frame it hits, 'board' once the 3 s are up.
function stepDitch(p, dt) {
  tickWeapons(p, dt);
  if (p.ditchHold && !(p.ditchT > 0)) {
    parkDitch(p);
    return 'board';
  }
  p.ditchT -= dt;
  const k = 1 - Math.exp(-dt * 6);
  const n = qSlerp(planeQuat(p), levelQuat(p.ditchH || 0), k);
  p.qx = n.x;
  p.qy = n.y;
  p.qz = n.z;
  p.qw = n.w;
  p.alt += (PLANE.ditchAlt - (p.alt || 0)) * k;
  p.x = p.ditchX;
  p.z = p.ditchZ;
  p.speed = 0;
  syncAirAngles(p);
  if (p.ditchT <= 0) {
    p.ditchT = 0;
    p.ditchHold = 1;
    parkDitch(p);
    return 'board';
  }
  return 0;
}

function stepPlane(p, dt, inp, world, env) {
  const netted = (p.netT || 0) > 0;
  if (netted) p.netT = Math.max(0, p.netT - dt);
  if (!p.alive || !p.playing) return 0;
  if ((p.ditchT || 0) > 0 || p.ditchHold) return stepDitch(p, dt);
  // A shot-down jet ignores the stick and drops its nose until it meets the sea or the ground.
  if (p.plunge) inp = { ...inp, up: false, down: false, left: false, right: false, rudderL: false, rudderR: false, pitchUp: false, pitchDown: true, boost: false };
  const slow = netted ? NET_SLOW_MUL : 1;
  const top = PLANE.top * slow;
  // Less airflow, less stick. At the stall you cannot hold the nose up against the drop.
  const aero = planeAero(p);
  const auth = aero.speed >= aero.vs ? 1 : 0.25 + 0.75 * (aero.speed / aero.vs) ** 2;
  const steer = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
  const rudder = (inp.rudderR ? 1 : 0) - (inp.rudderL ? 1 : 0);
  const pitchDir = (inp.pitchUp ? 1 : 0) - (inp.pitchDown ? 1 : 0);
  const drop = stallPitch(aero, planeBasis(p));
  // Rates ease in and out so a tap doesn't snap the nose. Positive pitch still pulls toward the canopy.
  const ease = 1 - Math.exp(-dt / PLANE.steerEase);
  p.rollV = (p.rollV || 0) + (-steer * PLANE.axisRate * auth - (p.rollV || 0)) * ease;
  p.pitchV = (p.pitchV || 0) + (pitchDir * PLANE.axisRate * auth + drop - (p.pitchV || 0)) * ease;
  p.yawV = (p.yawV || 0) + (-rudder * PLANE.rudder * auth - (p.yawV || 0)) * ease;
  if (p.plunge) {
    const wing = planeBasis(p).right.y;
    p.rollV = -wing * 3;
    p.pitchV = -2.6;
    p.yawV = 0;
  }
  // Left/right only rolls around the nose. Q/E is what yaws the heading.
  applyBodyRate(p, p.pitchV, p.yawV, p.rollV, dt);
  syncAirAngles(p);
  const nose = planeBasis(p).nose;

  // Full throttle balances drag at top speed in level flight, so a climb has to spend speed.
  // Gravity along the nose is the rest of that trade: nose up slows you, nose down speeds you up.
  if (inp.down) p.speed -= PLANE.brake * dt;
  else if (!inp.up) p.speed -= PLANE.coast * dt;
  else p.speed += PLANE.accel * (1 - Math.min(1.4, p.speed / top)) * dt;
  p.speed -= PLANE.grav * nose.y * dt;
  if (p.speed > top) p.speed = Math.max(top, p.speed - 24 * dt);
  p.speed = Math.max(p.plunge ? 36 : 0, p.speed);

  let vx = nose.x * p.speed + p.kx;
  let vz = nose.z * p.speed + p.kz;
  if (env?.wind) {
    const w = env.wind(p.x, p.z);
    vx += w.x * 0.25;
    vz += w.z * 0.25;
  }
  p.x += vx * dt;
  p.z += vz * dt;
  // Unsupported weight accelerates at gravity. A stall does not settle at one
  // sink rate: the longer it lasts, the faster you fall, up to stallFall.
  const liftNow = planeAero(p).lift;
  const hang = 1 - liftNow;
  let fallV = p.fallV || 0;
  const term = PLANE.stallFall;
  fallV += -PLANE.grav * hang * dt;
  if (fallV < 0) fallV += PLANE.grav * ((fallV * fallV) / (term * term)) * dt;
  if (liftNow >= 1) fallV *= Math.exp(-dt * 8);
  p.fallV = Math.abs(fallV) < 0.05 ? 0 : fallV;
  p.alt = (p.alt || 0) + (nose.y * p.speed + p.fallV) * dt;
  const k = Math.exp(-dt * 2.2);
  p.kx *= k;
  p.kz *= k;
  p.boosting = false;
  p.lean = p.roll || 0;
  tickWeapons(p, dt);

  const ground = surfaceY(world, p.x, p.z);
  if (p.alt <= ground + PLANE.belly) {
    if (world && world.isWater(p.x, p.z)) {
      beginDitch(p);
      p.alt = Math.min(p.alt, 0.2);
      return 'splash';
    }
    p.alt = ground;
    p.speed = 0;
    p.health = 0;
    p.alive = false;
    p.hurtT = 0;
    return 'crash';
  }
  return 0;
}

/** returns impact speed if we hit the shore, or 'crash' if a jet met the ground. `env.wind(x, z)` -> { x, z } m/s drift (see sim/weather.js playWind). */
export function stepPlayer(p, dt, input, world, env) {
  const inp = input || EMPTY_INPUT;
  if (isPlane(p)) return stepPlane(p, dt, inp, world, env);
  let bonk = 0;
  const netted = (p.netT || 0) > 0;
  if (netted) p.netT = Math.max(0, p.netT - dt);
  if (p.alive) {
    // Smuggler Run: the smuggler is quicker on the surf but burns fuel; in a stolen boat he
    // moves like that boat. Everyone else drives the standard jet surf.
    const sm = p.role === 'smuggler';
    const dis = p.disguise || null;
    const dry = sm && !dis && (p.fuel ?? 1) <= 0;
    const boosting = !!(inp.boost && !inp.down && !netted && !dis && !dry);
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
    if (sm && !dis && !dry) p.fuel = Math.max(0, (p.fuel ?? 1) - dt * (boosting ? SMUGGLER.burnBoost : inp.up ? SMUGGLER.burnCruise : SMUGGLER.burnIdle));
    const steer = (inp.right ? 1 : 0) - (inp.left ? 1 : 0);
    let turnRate = 2.1 - Math.min(1, Math.abs(p.speed) / 90) * 1.1;
    if (dis) turnRate = Math.min(turnRate, dis.turn);
    p.h += steer * turnRate * dt * (p.speed < -0.5 ? -1 : 1);
    p.lean += (-steer * Math.min(1, Math.abs(p.speed) / 22) * 0.45 - p.lean) * Math.min(1, dt * 6);
    // The smuggler doesn't heal: every net and ram the police land should count.
    tickWeapons(p, dt);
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
  if (isPlane(p)) {
    const dir = noseDir(p);
    const nose = 8.2;
    return { x: p.x + dir.x * nose, y: (p.alt || 0) + 0.4 + dir.y * nose, z: p.z + dir.z * nose };
  }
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

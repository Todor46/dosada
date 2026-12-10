// Weather frames, shared by the server (gameplay wind) and the browser (rendering).
// Pure: no clocks, no Math.random, no DOM. Everything that should look the same for every player
// derives from the frame (seed, grids) plus world position and the shared server time.
// Frame format: see weather-contract.md / docs. World axes: x = east, z = SOUTH, metres.

const N = 5; // model grid is 5x5
export const NODATA = 255;

// ---------------------------------------------------------------- base64 + decode
export function encodeRadar(u8) {
  if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function decodeB64(s) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/** Wire frame -> frame with radar.data as a Uint8Array. Idempotent; null stays null. */
export function decodeFrame(wire) {
  if (!wire) return null;
  const r = wire.radar;
  if (!r || typeof r.data !== 'string') return wire;
  return { ...wire, radar: { ...r, data: decodeB64(r.data) } };
}

// ---------------------------------------------------------------- rain
/** Marshall-Palmer Z = 200 R^1.6. dBZ -> mm/h. */
export function dbzToMmh(dbz) {
  if (!(dbz > 0)) return 0;
  return Math.pow(Math.pow(10, dbz / 10) / 200, 1 / 1.6);
}
export function mmhToDbz(mmh) {
  if (!(mmh > 0)) return 0;
  return 10 * Math.log10(200 * Math.pow(mmh, 1.6));
}
const MMH = new Float32Array(256);
for (let v = 1; v < 255; v++) MMH[v] = dbzToMmh(v - 32);

// Wire frames (base64 string) work too: decoded once and kept beside, never on, the frame.
const decoded = new WeakMap();
const radarData = (frame) => {
  const d = frame?.radar?.data;
  if (!d) return null;
  if (typeof d !== 'string') return d;
  let u8 = decoded.get(frame.radar);
  if (!u8) decoded.set(frame.radar, (u8 = decodeB64(d)));
  return u8;
};

/** mm/h at (x, z) at shared time tMs: the radar grid advected by motion since frame.t, bilinear. */
export function rainAt(frame, x, z, tMs) {
  const d = radarData(frame);
  if (!d) return 0;
  const r = frame.radar;
  const dt = Number.isFinite(tMs) ? (tMs - frame.t) / 1000 : 0;
  const m = frame.motion || { u: 0, v: 0 };
  const fi = (x - m.u * dt - r.x0) / r.cell;
  const fj = (z - m.v * dt - r.z0) / r.cell;
  if (!(fi >= 0 && fj >= 0 && fi <= r.cols - 1 && fj <= r.rows - 1)) return 0;
  const i = Math.min(r.cols - 2, Math.floor(fi)),
    j = Math.min(r.rows - 2, Math.floor(fj));
  const a = fi - i,
    b = fj - j;
  const k = j * r.cols + i;
  return (MMH[d[k]] * (1 - a) + MMH[d[k + 1]] * a) * (1 - b) + (MMH[d[k + r.cols]] * (1 - a) + MMH[d[k + r.cols + 1]] * a) * b;
}

// ---------------------------------------------------------------- 5x5 model grid
function gridLerp(frame, arr, stride, x, z, out) {
  const g = frame.grid;
  const fi = Math.min(N - 1, Math.max(0, (x - g.x0) / g.dx));
  const fj = Math.min(N - 1, Math.max(0, (z - g.z0) / g.dz));
  const i = Math.min(N - 2, Math.floor(fi)),
    j = Math.min(N - 2, Math.floor(fj));
  const a = fi - i,
    b = fj - j;
  const w00 = (1 - a) * (1 - b),
    w10 = a * (1 - b),
    w01 = (1 - a) * b,
    w11 = a * b;
  const p00 = (j * N + i) * stride,
    p10 = p00 + stride,
    p01 = p00 + N * stride,
    p11 = p01 + stride;
  for (let c = 0; c < stride; c++) out[c] = arr[p00 + c] * w00 + arr[p10 + c] * w10 + arr[p01 + c] * w01 + arr[p11 + c] * w11;
  return out;
}

export function cloudAt(frame, x, z) {
  if (!frame?.cloud || !frame.grid) return { low: 0, mid: 0, high: 0 };
  const o = gridLerp(frame, frame.cloud, 3, x, z, [0, 0, 0]);
  return { low: o[0], mid: o[1], high: o[2] };
}

/** m/s, the direction the air moves TOWARD (u east, v south). */
export function windAt(frame, x, z) {
  if (!frame?.wind || !frame.grid) return { u: 0, v: 0 };
  const o = gridLerp(frame, frame.wind, 2, x, z, [0, 0]);
  return { u: o[0], v: o[1] };
}

const r2 = (v) => Math.round(v * 100) / 100;
/** Gameplay drift in m/s: 0.15 x wind, capped at 3, rounded so server and client agree bit-for-bit. */
export function playWind(frame, x, z) {
  const w = windAt(frame, x, z);
  let px = w.u * 0.15,
    pz = w.v * 0.15;
  const m = Math.hypot(px, pz);
  if (m > 3) {
    px *= 3 / m;
    pz *= 3 / m;
  }
  return { x: r2(px) + 0, z: r2(pz) + 0 };
}

export function meanWind(frame) {
  if (!frame?.wind) return { u: 0, v: 0 };
  let u = 0,
    v = 0;
  const n = frame.wind.length / 2;
  for (let k = 0; k < n; k++) {
    u += frame.wind[2 * k];
    v += frame.wind[2 * k + 1];
  }
  return { u: u / n, v: v / n };
}

/** Metres: frame.drift plus mean wind since frame.t. */
export function cloudDrift(frame, tMs) {
  if (!frame) return { x: 0, z: 0 };
  const d = frame.drift || { x: 0, z: 0 };
  const m = meanWind(frame);
  const dt = Number.isFinite(tMs) ? (tMs - frame.t) / 1000 : 0;
  return { x: d.x + m.u * dt, z: d.z + m.v * dt };
}

/** THREE.Fog near/far from visibility; 30 km gives the game's default 2500..30000. */
export function fogRange(vis) {
  const far = Math.min(30000, Math.max(150, Number.isFinite(vis) ? vis : 30000));
  return { near: Math.round(far / 12), far };
}

// ---------------------------------------------------------------- hashing + noise
export function hash3(a, b, c) {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) + 0x7f4a7c15, 0x165667b1) ^ Math.imul((c | 0) - 0x61c88647, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
function vnoise(x, z, s) {
  const ix = Math.floor(x),
    iz = Math.floor(z);
  let fx = x - ix,
    fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fz = fz * fz * (3 - 2 * fz);
  const a = hash3(ix, iz, s),
    b = hash3(ix + 1, iz, s),
    c = hash3(ix, iz + 1, s),
    d = hash3(ix + 1, iz + 1, s);
  return (a + (b - a) * fx) * (1 - fz) + (c + (d - c) * fx) * fz;
}
const fbm = (x, z, s) => (vnoise(x, z, s) + 0.5 * vnoise(x * 2.03 + 17.3, z * 2.03 - 9.1, s + 1) + 0.25 * vnoise(x * 4.1 - 3.7, z * 4.1 + 5.9, s + 2)) / 1.75;

// ---------------------------------------------------------------- lightning
/** Strikes whose time falls in 4-second bucket `bucket`; only from (seed, bucket, cell). */
export function strikesIn(frame, bucket) {
  const L = frame?.lightning || 0;
  const d = radarData(frame);
  if (!(L > 0) || !d) return [];
  const strong = [],
    mid = [];
  for (let k = 0; k < d.length; k++) {
    const v = d[k];
    if (v === 0 || v === NODATA) continue;
    if (v - 32 >= 38) strong.push(k);
    else if (v - 32 >= 28) mid.push(k);
  }
  if (!strong.length && !mid.length) return [];
  const r = frame.radar;
  const m = frame.motion || { u: 0, v: 0 };
  const seed = frame.seed | 0;
  const out = [];
  for (let s = 0; s < 8; s++) {
    if (hash3(seed, bucket, s) >= L * 0.12) continue;
    const useStrong = strong.length && (!mid.length || hash3(seed ^ 0x51ed, bucket, s) < 0.85);
    const list = useStrong ? strong : mid;
    const k = list[Math.floor(hash3(seed ^ 0x2c1b, bucket, s) * list.length)];
    const at = bucket * 4000 + Math.floor(hash3(seed ^ 0x7a3d, bucket, s) * 4000);
    const dt = (at - frame.t) / 1000;
    out.push({
      x: r.x0 + (k % r.cols) * r.cell + (hash3(seed, k, s + 11) - 0.5) * r.cell + m.u * dt,
      z: r.z0 + Math.floor(k / r.cols) * r.cell + (hash3(seed, k, s + 23) - 0.5) * r.cell + m.v * dt,
      at,
      power: 0.4 + 0.6 * hash3(seed ^ 0x3f1, bucket, s),
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

// ---------------------------------------------------------------- HUD text
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
/** Compass point the wind comes FROM, for (u east, v south) TOWARD. */
export function windFrom(u, v) {
  const deg = ((Math.atan2(-u, v) * 180) / Math.PI + 360) % 360;
  return COMPASS[Math.round(deg / 45) % 8];
}
export function describe(frame, x, z, tMs) {
  if (!frame) return 'Clear · calm';
  const mmh = rainAt(frame, x, z, tMs);
  const c = cloudAt(frame, x, z);
  const w = windAt(frame, x, z);
  const sp = Math.hypot(w.u, w.v);
  let sky;
  if (mmh >= 2 && (frame.lightning || 0) >= 0.5) sky = 'Thunderstorm';
  else if (mmh >= 8) sky = 'Heavy rain';
  else if (mmh >= 2) sky = 'Rain';
  else if (mmh >= 0.1) sky = 'Light rain';
  else if (frame.vis < 1000) sky = 'Fog';
  else if (frame.vis < 5000) sky = 'Mist';
  else {
    const cov = Math.max(c.low, c.mid * 0.8, c.high * 0.5);
    sky = cov < 0.15 ? 'Clear' : cov < 0.45 ? 'Partly cloudy' : cov < 0.85 ? 'Cloudy' : 'Overcast';
  }
  const wind = sp < 0.5 ? 'calm' : `${windFrom(w.u, w.v)} ${Math.round(sp * 1.94384)} kt`;
  return `${sky} · ${wind}`;
}

// ---------------------------------------------------------------- presets
// The frame layout the server also uses for live data: 61x41 km radar window and the 5x5 model
// grid over the game box (world x +-13142, z +-9949).
export const RADAR_LAYOUT = { cols: 61, rows: 41, x0: -30000, z0: -20000, cell: 1000 };
export const GRID_LAYOUT = { n: N, x0: -13142, z0: -9949, dx: 6571, dz: 4974.5 };
export const ATTRIBUTION_PRESET = 'Synthetic weather preset';

// from = meteorological direction (degrees the wind comes from)
const PRESETS = {
  clear: { from: 315, speed: 3, gust: 5, vis: 30000, lightning: 0, cloud: [0.08, 0.1, 0.2], motion: { u: 4, v: 4 } },
  rain: { from: 135, speed: 6, gust: 10, vis: 8000, lightning: 0, cloud: [0.85, 0.75, 0.5], motion: { u: 7, v: -5 } },
  storm: { from: 225, speed: 14, gust: 22, vis: 3000, lightning: 0.8, cloud: [1, 0.95, 0.8], motion: { u: 10, v: -8 } },
  fog: { from: 340, speed: 0.6, gust: 1.5, vis: 600, lightning: 0, cloud: [1, 0.2, 0.1], motion: { u: 0.5, v: 0.5 } },
  bura: { from: 45, speed: 18, gust: 30, vis: 30000, lightning: 0, cloud: [0.02, 0.05, 0.1], motion: { u: -12, v: 12 } },
};
export const PRESET_NAMES = Object.keys(PRESETS);

/** Toward-vector (u east, v south) from a meteorological direction and speed. */
export function fromMet(fromDeg, speed) {
  const a = (fromDeg * Math.PI) / 180;
  return { u: -speed * Math.sin(a), v: speed * Math.cos(a) };
}

function presetDbz(name, px, pz, mu, mv) {
  if (name === 'rain') {
    // a broad band across the motion, repeating every 120 km, with noisy texture on top
    const m = Math.hypot(mu, mv);
    const along = (px * mu + pz * mv) / m;
    const band = 0.5 + 0.5 * Math.cos((2 * Math.PI * along) / 120000);
    const n = fbm(px / 9000, pz / 9000, 101);
    const k = 0.6 * n + 0.5 * band - 0.08;
    return k < 0.2 ? 0 : Math.min(36, 18 + (k - 0.2) * 32);
  }
  if (name === 'storm') {
    const bg = fbm(px / 15000, pz / 15000, 202);
    const cell = fbm(px / 5000, pz / 5000, 303);
    const strat = bg > 0.4 ? 18 + (bg - 0.4) * 40 : 0;
    const conv = cell > 0.56 ? 30 + ((cell - 0.56) / 0.26) * 20 : 0;
    return Math.min(50, Math.max(strat, conv * (0.6 + bg)));
  }
  return 0;
}

/** Synthetic frame for 'clear' | 'rain' | 'storm' | 'fog' | 'bura'. Rain is generated at tMs, moving with motion. */
export function presetFrame(name, tMs, seq = 0) {
  const p = PRESETS[name];
  if (!p) return null;
  const pi = PRESET_NAMES.indexOf(name);
  const tSec = tMs / 1000;
  const L = RADAR_LAYOUT;
  const data = new Uint8Array(L.cols * L.rows);
  const { u: mu, v: mv } = p.motion;
  for (let j = 0; j < L.rows; j++)
    for (let i = 0; i < L.cols; i++) {
      const dbz = presetDbz(name, L.x0 + i * L.cell - mu * tSec, L.z0 + j * L.cell - mv * tSec, mu, mv);
      data[j * L.cols + i] = dbz >= 5 ? Math.min(254, Math.round(dbz) + 32) : 0;
    }
  const base = fromMet(p.from, p.speed);
  const G = GRID_LAYOUT;
  const wind = [],
    cloud = [];
  const slow = Math.floor(tMs / 600000); // grid texture changes every 10 min
  for (let j = 0; j < N; j++)
    for (let i = 0; i < N; i++) {
      const k = 0.85 + 0.3 * hash3(i + 7 * j, slow, 400 + pi);
      const turn = (hash3(i + 7 * j, slow, 500 + pi) - 0.5) * 0.3;
      const c = Math.cos(turn),
        s = Math.sin(turn);
      wind.push(r2((base.u * c - base.v * s) * k), r2((base.u * s + base.v * c) * k));
      for (let l = 0; l < 3; l++) cloud.push(r2(Math.min(1, Math.max(0, p.cloud[l] + (hash3(i + 7 * j, slow, 600 + l + 3 * pi) - 0.5) * 0.1))));
    }
  const frame = {
    seq,
    t: tMs,
    seed: (Math.floor(tMs / 60000) * 2654435761 + pi * 97 + 1) >>> 0,
    radar: { ...L, data: encodeRadar(data) },
    motion: { ...p.motion },
    drift: { x: 0, z: 0 },
    grid: { ...G },
    cloud,
    wind,
    gust: p.gust,
    vis: p.vis,
    lightning: p.lightning,
    source: 'preset:' + name,
    attribution: ATTRIBUTION_PRESET,
  };
  // Pure function of tMs: drift from the start of the UTC day (the server keeps its own running integral).
  const m = meanWind(frame);
  const day = (tMs % 86400000) / 1000;
  frame.drift = { x: r2(m.u * day), z: r2(m.v * day) };
  return frame;
}

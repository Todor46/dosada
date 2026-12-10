// Live weather for the bay: three free sources, each polled on its own clock, composed into small
// frames (format in src/sim/weather.js) that the server relays to every player.
// - Radar, every 5 min: EUMETNET OPERA European composite (DBZH, 1 km, CC BY 4.0), Cloud-Optimised
//   GeoTIFFs on EUMETSAT's S3. geotiff reads just our window with HTTP Range requests. The files
//   appear ~15-20 min after their timestamp, so we walk back in 5-min steps until one exists.
// - Model, every 15 min: Open-Meteo, ItaliaMeteo ICON-2I (2 km) at 25 points over the game box:
//   cloud layers, 10 m wind, gusts, precipitation, lightning potential. 25 points cost 25 calls of the
//   10,000/day free quota, so never faster than every 15 min.
// - METAR, every 10 min: Tivat airport (LYTV) from aviationweather.gov: observed wind, gust, visibility.
// Each source fails on its own with backoff; the poller never throws. WEATHER_PRESET skips the network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toGeo, toWorld } from './src/geo.js';
import { encodeRadar, decodeFrame, presetFrame, meanWind, windAt, fromMet, mmhToDbz, hash3, windFrom, PRESET_NAMES, RADAR_LAYOUT, GRID_LAYOUT, NODATA } from './src/sim/weather.js';

const CACHE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cache', 'weather.json');
const OPERA = 'https://s3.r1.cloud.eumetsat.int/openradar-24h';
const OPEN_METEO = 'https://api.open-meteo.com/v1/forecast';
const METAR = 'https://aviationweather.gov/api/data/metar?ids=LYTV&format=json';
const TIVAT = toWorld(42.4047, 18.7233);
const ATTRIBUTION = 'Radar: EUMETNET OPERA (CC BY 4.0) · Model: Open-Meteo / ItaliaMeteo ICON-2I · METAR: aviationweather.gov';
const MIN = 60000;

// ---------------------------------------------------------------- OPERA projection
// Lambert azimuthal equal-area on the WGS84 ellipsoid (EPSG method 9820), as in the files' GeoKeys:
// lat0 55, lon0 10, false easting 1,950,000, false northing -2,100,000. Pixel col = x/1000, row = -y/1000.
const A = 6378137;
const F = 1 / 298.257223563;
const E2 = 2 * F - F * F;
const E = Math.sqrt(E2);
const D2R = Math.PI / 180;
const qOf = (s) => (1 - E2) * (s / (1 - E2 * s * s) - (1 / (2 * E)) * Math.log((1 - E * s) / (1 + E * s)));
const QP = qOf(1);
const RQ = A * Math.sqrt(QP / 2);
export const LAEA = { lat0: 55, lon0: 10, fe: 1950000, fn: -2100000, res: 1000 };
const S0 = Math.sin(LAEA.lat0 * D2R);
const B0 = Math.asin(qOf(S0) / QP);
const DD = (A * Math.cos(LAEA.lat0 * D2R)) / (Math.sqrt(1 - E2 * S0 * S0) * RQ * Math.cos(B0));

/** lat/lon (degrees) -> OPERA projected metres { x, y }. */
export function laeaForward(lat, lon) {
  const beta = Math.asin(qOf(Math.sin(lat * D2R)) / QP);
  const dl = (lon - LAEA.lon0) * D2R;
  const b = RQ * Math.sqrt(2 / (1 + Math.sin(B0) * Math.sin(beta) + Math.cos(B0) * Math.cos(beta) * Math.cos(dl)));
  return {
    x: LAEA.fe + b * DD * Math.cos(beta) * Math.sin(dl),
    y: LAEA.fn + (b / DD) * (Math.cos(B0) * Math.sin(beta) - Math.sin(B0) * Math.cos(beta) * Math.cos(dl)),
  };
}
/** lat/lon -> fractional OPERA pixel (col, row); the integer part is the pixel index. */
export function laeaPixel(lat, lon, origin = [0, 0], res = [LAEA.res, -LAEA.res]) {
  const p = laeaForward(lat, lon);
  return { col: (p.x - origin[0]) / res[0], row: (p.y - origin[1]) / res[1] };
}

// ---------------------------------------------------------------- radar
const pad = (n) => String(n).padStart(2, '0');
function operaUrl(t) {
  const d = new Date(t);
  const Y = d.getUTCFullYear(),
    M = pad(d.getUTCMonth() + 1),
    D = pad(d.getUTCDate());
  return `${OPERA}/${Y}/${M}/${D}/OPERA/COMP/OPERA@${Y}${M}${D}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}@0@DBZH.tiff`;
}

/** Newest composite at or before `now` (5-min steps back, up to 45 min). HEAD is cheap. */
async function latestRadarTime(now, ua) {
  const top = Math.floor(now / (5 * MIN)) * 5 * MIN;
  for (let k = 0; k <= 9; k++) {
    const t = top - k * 5 * MIN;
    const res = await fetch(operaUrl(t), { method: 'HEAD', headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(10000) });
    if (res.ok) return t;
    if (res.status !== 404 && res.status !== 403) throw new Error(`OPERA HTTP ${res.status}`);
  }
  return null;
}

/** Read one composite and resample it onto the world radar grid (x east, z south, row 0 = north). */
export async function readRadar(t, ua) {
  const { fromUrl } = await import('geotiff');
  const signal = AbortSignal.timeout(30000);
  const tiff = await fromUrl(operaUrl(t), { headers: { 'User-Agent': ua } }, signal);
  const im = await tiff.getImage();
  const origin = im.getOrigin();
  const res = im.getResolution();
  const L = RADAR_LAYOUT;
  // world cell centres -> pixel coords; the LAEA grid is rotated ~7 degrees against north here
  const px = new Float64Array(L.cols * L.rows * 2);
  let c0 = Infinity,
    c1 = -Infinity,
    r0 = Infinity,
    r1 = -Infinity;
  for (let j = 0; j < L.rows; j++)
    for (let i = 0; i < L.cols; i++) {
      const g = toGeo(L.x0 + i * L.cell, L.z0 + j * L.cell);
      const p = laeaPixel(g.lat, g.lon, origin, res);
      const k = (j * L.cols + i) * 2;
      px[k] = p.col;
      px[k + 1] = p.row;
      c0 = Math.min(c0, p.col);
      c1 = Math.max(c1, p.col);
      r0 = Math.min(r0, p.row);
      r1 = Math.max(r1, p.row);
    }
  const win = [Math.floor(c0) - 1, Math.floor(r0) - 1, Math.floor(c1) + 2, Math.floor(r1) + 2];
  const w = win[2] - win[0];
  const ras = await im.readRasters({ window: win, samples: [0], signal });
  const band = ras[0];
  const out = new Uint8Array(L.cols * L.rows);
  let max = 0,
    wet = 0,
    covered = 0;
  for (let k = 0; k < out.length; k++) {
    const v = band[(Math.floor(px[2 * k + 1]) - win[1]) * w + (Math.floor(px[2 * k]) - win[0])];
    // NaN = covered but dry; anything below -1000 (-9.999e6) = outside radar coverage
    let q;
    if (Number.isNaN(v)) q = 0;
    else if (!(v > -1000)) q = NODATA;
    else q = v < 5 ? 0 : Math.min(254, Math.round(v) + 32);
    out[k] = q;
    if (q !== NODATA) covered++;
    if (q && q !== NODATA) {
      wet++;
      max = Math.max(max, q - 32);
    }
  }
  return { t, data: out, max, wet, covered, window: win };
}

/** Block-match two radar grids (search +-6 cells). Returns m/s or null when there's too little echo. */
export function estimateMotion(prev, cur, dtSec, L = RADAR_LAYOUT) {
  const R = 6;
  const val = (d, i, j) => (i < 0 || j < 0 || i >= L.cols || j >= L.rows ? -1 : d[j * L.cols + i] === NODATA ? -1 : d[j * L.cols + i] ? d[j * L.cols + i] - 32 : 0);
  let echoes = 0;
  for (let k = 0; k < cur.length; k++) if (cur[k] && cur[k] !== NODATA && prev[k] && prev[k] !== NODATA) echoes++;
  if (echoes < 25 || !(dtSec > 0)) return null;
  const score = new Float64Array((2 * R + 1) ** 2).fill(Infinity);
  let best = -1;
  for (let dj = -R; dj <= R; dj++)
    for (let di = -R; di <= R; di++) {
      let s = 0,
        n = 0;
      for (let j = 0; j < L.rows; j++)
        for (let i = 0; i < L.cols; i++) {
          const a = val(cur, i, j),
            b = val(prev, i - di, j - dj);
          if (a < 0 || b < 0 || (a === 0 && b === 0)) continue;
          s += Math.abs(a - b);
          n++;
        }
      const idx = (dj + R) * (2 * R + 1) + (di + R);
      if (n >= 25) score[idx] = s / n;
      if (best < 0 || score[idx] < score[best]) best = idx;
    }
  if (best < 0 || !Number.isFinite(score[best])) return null;
  const bi = (best % (2 * R + 1)) - R,
    bj = Math.floor(best / (2 * R + 1)) - R;
  // parabolic sub-cell refinement on each axis
  const at = (i, j) => (Math.abs(i) > R || Math.abs(j) > R ? Infinity : score[(j + R) * (2 * R + 1) + (i + R)]);
  const refine = (m, c, p) => (Number.isFinite(m) && Number.isFinite(p) && m + p - 2 * c > 0 ? (0.5 * (m - p)) / (m + p - 2 * c) : 0);
  const fi = bi + refine(at(bi - 1, bj), at(bi, bj), at(bi + 1, bj));
  const fj = bj + refine(at(bi, bj - 1), at(bi, bj), at(bi, bj + 1));
  return { u: (fi * L.cell) / dtSec, v: (fj * L.cell) / dtSec };
}

// ---------------------------------------------------------------- model
export function gridPoints(G = GRID_LAYOUT) {
  const pts = [];
  for (let j = 0; j < G.n; j++) for (let i = 0; i < G.n; i++) pts.push(toGeo(G.x0 + i * G.dx, G.z0 + j * G.dz));
  return pts;
}
const VARS = 'cloud_cover_low,cloud_cover_mid,cloud_cover_high,wind_speed_10m,wind_direction_10m,wind_gusts_10m,precipitation,lightning_potential';

async function fetchModel(ua, model) {
  const pts = gridPoints();
  const q = new URLSearchParams({
    latitude: pts.map((p) => p.lat.toFixed(4)).join(','),
    longitude: pts.map((p) => p.lon.toFixed(4)).join(','),
    minutely_15: VARS,
    wind_speed_unit: 'ms',
    timezone: 'GMT',
    forecast_minutely_15: '8',
    past_minutely_15: '4',
  });
  if (model) q.set('models', model);
  const res = await fetch(`${OPEN_METEO}?${q}`, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}: ${text.slice(0, 200)}`);
  return parseModel(JSON.parse(text), Date.now());
}

/** Open-Meteo multi-point reply -> per-point arrays at the 15-min step nearest `now`. */
export function parseModel(body, now) {
  const list = Array.isArray(body) ? body : [body];
  if (list.length !== GRID_LAYOUT.n ** 2) throw new Error(`expected 25 points, got ${list.length}`);
  const times = (list[0].minutely_15?.time || []).map((s) => Date.parse(s + 'Z'));
  if (!times.length) throw new Error('no minutely_15 data');
  let k = 0;
  for (let i = 1; i < times.length; i++) if (Math.abs(times[i] - now) < Math.abs(times[k] - now)) k = i;
  const m = { t: times[k], cloud: [], wind: [], gust: [], precip: [], lpi: [], complete: true };
  for (const p of list) {
    const s = p.minutely_15 || {};
    const at = (name) => {
      const v = s[name]?.[k];
      return typeof v === 'number' && Number.isFinite(v) ? v : null;
    };
    const sp = at('wind_speed_10m'),
      dir = at('wind_direction_10m');
    if (sp == null || dir == null) m.complete = false;
    const w = fromMet(dir ?? 0, sp ?? 0);
    m.wind.push(w.u, w.v);
    for (const c of ['cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high']) m.cloud.push((at(c) ?? 0) / 100);
    m.gust.push(at('wind_gusts_10m') ?? sp ?? 0);
    m.precip.push((at('precipitation') ?? 0) * 4); // mm per 15 min -> mm/h
    m.lpi.push(at('lightning_potential'));
  }
  return m;
}

// ---------------------------------------------------------------- METAR
const KT = 0.514444;
const COVER = { FEW: 0.2, SCT: 0.45, BKN: 0.75, OVC: 1, VV: 1 };
/** aviationweather.gov JSON METAR -> { t, dir (from, deg, null = variable), speed, gust (m/s), vis (m), cloud floors }. */
export function parseMetar(body) {
  const o = Array.isArray(body) ? body[0] : body;
  if (!o || typeof o !== 'object') return null;
  const raw = String(o.rawOb || '');
  const out = { t: Number.isFinite(o.obsTime) ? o.obsTime * 1000 : Date.parse(o.reportTime) || null, dir: null, speed: null, gust: null, vis: null, cloud: { low: 0, mid: 0, high: 0 }, raw };
  const wm = raw.match(/\b(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)\b/);
  const unit = wm?.[4] === 'MPS' ? 1 : KT;
  if (Number.isFinite(o.wspd)) out.speed = o.wspd * KT;
  else if (wm) out.speed = +wm[2] * unit;
  if (Number.isFinite(o.wdir)) out.dir = o.wdir;
  else if (wm && wm[1] !== 'VRB') out.dir = +wm[1];
  if (Number.isFinite(o.wgst)) out.gust = o.wgst * KT;
  else if (wm?.[3]) out.gust = +wm[3] * unit;
  // visibility: the raw group is metres in Europe (9999 = 10 km or more); the JSON field is statute miles ("6+")
  if (/\bCAVOK\b/.test(raw)) out.vis = 30000;
  else {
    const vm = raw.replace(/^.*?(KT|MPS)\s+(\d{3}V\d{3}\s+)?/, '').match(/^(\d{4})(NDV)?\b/);
    if (vm) out.vis = +vm[1] >= 9999 ? 30000 : +vm[1];
    else if (o.visib != null) {
      const s = String(o.visib);
      const n = parseFloat(s);
      if (Number.isFinite(n)) out.vis = s.includes('+') || n >= 6 ? 30000 : Math.round(n * 1609);
    }
  }
  for (const c of o.clouds || []) {
    const f = COVER[c.cover] || 0;
    const base = Number.isFinite(c.base) ? c.base : 99999; // feet
    const layer = base < 6500 ? 'low' : base < 20000 ? 'mid' : 'high';
    out.cloud[layer] = Math.max(out.cloud[layer], f);
  }
  return out;
}

async function fetchMetar(ua) {
  const res = await fetch(METAR, { headers: { 'User-Agent': ua, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`METAR HTTP ${res.status}: ${text.slice(0, 200)}`);
  if (!text.trim()) throw new Error('METAR: empty reply');
  const m = parseMetar(JSON.parse(text));
  if (!m || m.speed == null) throw new Error('METAR: no wind in ' + text.slice(0, 200));
  return m;
}

// ---------------------------------------------------------------- compose
const r2 = (v) => Math.round(v * 100) / 100;
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/** Model precipitation (mm/h on the 5x5 grid) -> a radar-like grid, bilinear, inverse Marshall-Palmer. */
export function radarFromModel(precip) {
  const L = RADAR_LAYOUT;
  const G = GRID_LAYOUT;
  const frame = { grid: G, wind: [] };
  for (let k = 0; k < 25; k++) frame.wind.push(precip[k], 0);
  const data = new Uint8Array(L.cols * L.rows);
  for (let j = 0; j < L.rows; j++)
    for (let i = 0; i < L.cols; i++) {
      const dbz = mmhToDbz(windAt(frame, L.x0 + i * L.cell, L.z0 + j * L.cell).u);
      data[j * L.cols + i] = dbz >= 5 ? Math.min(254, Math.round(dbz) + 32) : 0;
    }
  return data;
}

/** One frame from whatever we have. Exported so it can be tested offline. */
export function composeFrame({ radar, model, metar, motion, last, seq, now }) {
  const L = RADAR_LAYOUT;
  const G = GRID_LAYOUT;
  let data, source, t;
  if (radar) {
    data = radar.data;
    source = 'live';
    t = radar.t;
  } else if (model) {
    data = radarFromModel(model.precip);
    source = 'model';
    t = model.t;
  } else return null;
  const obsOnly = !model && metar?.speed != null && metar.dir != null ? fromMet(metar.dir, metar.speed) : { u: 0, v: 0 };
  const wind = model ? model.wind.slice() : Array.from({ length: 50 }, (_, k) => (k % 2 ? obsOnly.v : obsOnly.u));
  const cloud = model ? model.cloud.slice() : new Array(75).fill(0);
  let gust = model ? Math.max(...model.gust) : 0;
  // METAR at Tivat: scale (and, above 3 kt, rotate) the model wind so it matches there
  if (metar && metar.speed != null && model) {
    const f = { grid: G, wind };
    const w = windAt(f, TIVAT.x, TIVAT.z);
    const ms = Math.hypot(w.u, w.v);
    const obs = metar.dir != null ? fromMet(metar.dir, metar.speed) : null;
    if (ms < 0.5) {
      if (obs) for (let k = 0; k < 25; k++) (wind[2 * k] += obs.u - w.u), (wind[2 * k + 1] += obs.v - w.v);
    } else {
      const s = Math.min(4, Math.max(0.25, metar.speed / ms));
      let rot = 0;
      if (obs && metar.speed > 3 * KT) rot = Math.atan2(obs.v, obs.u) - Math.atan2(w.v, w.u);
      const c = Math.cos(rot) * s,
        sn = Math.sin(rot) * s;
      for (let k = 0; k < 25; k++) {
        const u = wind[2 * k],
          v = wind[2 * k + 1];
        wind[2 * k] = u * c - v * sn;
        wind[2 * k + 1] = u * sn + v * c;
      }
      gust *= s;
    }
  }
  if (metar?.gust != null) gust = metar.gust;
  if (metar) for (let k = 0; k < 25; k++) ['low', 'mid', 'high'].forEach((l, li) => (cloud[3 * k + li] = Math.max(cloud[3 * k + li], metar.cloud[l] * 0.8)));
  // rain under a grid point means low cloud there, whatever the model says
  let maxDbz = 0;
  for (const v of data) if (v && v !== NODATA) maxDbz = Math.max(maxDbz, v - 32);
  for (let j = 0; j < G.n; j++)
    for (let i = 0; i < G.n; i++) {
      const ci = Math.round((G.x0 + i * G.dx - L.x0) / L.cell),
        cj = Math.round((G.z0 + j * G.dz - L.z0) / L.cell);
      let m = 0;
      for (let b = -2; b <= 2; b++)
        for (let a = -2; a <= 2; a++) {
          const ii = ci + a,
            jj = cj + b;
          if (ii < 0 || jj < 0 || ii >= L.cols || jj >= L.rows) continue;
          const v = data[jj * L.cols + ii];
          if (v && v !== NODATA) m = Math.max(m, v - 32);
        }
      if (m >= 20) cloud[3 * (j * G.n + i)] = Math.max(cloud[3 * (j * G.n + i)], 0.8);
    }
  // visibility: observed if we have it, else rougher from the model's rain at the centre
  let vis = metar?.vis;
  if (!Number.isFinite(vis)) {
    const c = model ? model.precip[12] : 0;
    vis = Math.round(30000 / (1 + 1.5 * c));
  }
  // lightning potential (J/kg) -> 0..1; radar echoes above 40-45 dBZ also mean thunder is likely
  const lpis = (model?.lpi || []).filter((v) => v != null);
  let lightning = lpis.length ? clamp01(Math.max(...lpis) / 2) : 0;
  if (maxDbz >= 45) lightning = Math.max(lightning, lpis.length ? 0.3 : 0.5);
  else if (maxDbz >= 40 && !lpis.length) lightning = Math.max(lightning, 0.2);
  const frame = {
    seq,
    t,
    seed: 0,
    radar: { ...L, data: encodeRadar(data) },
    motion: { u: 0, v: 0 },
    drift: { x: 0, z: 0 },
    grid: { ...G },
    cloud: cloud.map((v) => r2(clamp01(v))),
    wind: wind.map(r2),
    gust: r2(Math.max(gust, 0)),
    vis,
    lightning: r2(lightning),
    source,
    attribution: ATTRIBUTION,
  };
  const mw = meanWind(frame);
  frame.motion = motion ? { u: r2(motion.u), v: r2(motion.v) } : { u: r2(mw.u), v: r2(mw.v) };
  frame.drift = nextDrift(last, t);
  frame.seed = (Math.floor(hash3(seq, Math.floor(t / 1000), now | 0) * 4294967296) >>> 0) || 1;
  return frame;
}

/** Running integral of the mean wind: continuous with what clients extrapolated from the last frame. */
export function nextDrift(last, t) {
  if (!last) return { x: 0, z: 0 };
  const m = meanWind(last);
  const d = last.drift || { x: 0, z: 0 };
  const dt = (t - last.t) / 1000;
  return { x: Math.round((d.x + m.u * dt) * 10) / 10, z: Math.round((d.z + m.v * dt) * 10) / 10 };
}

/** One-line log summary of a frame. */
export function summarize(frame) {
  const f = decodeFrame(frame);
  if (!f) return 'off';
  let max = 0,
    wet = 0;
  for (const v of f.radar.data) if (v && v !== NODATA) (max = Math.max(max, v - 32)), wet++;
  const m = meanWind(f);
  const sp = Math.hypot(m.u, m.v);
  const mean = (l) => f.cloud.filter((_, k) => k % 3 === l).reduce((a, b) => a + b, 0) / 25;
  return `max ${max} dBZ (${((100 * wet) / f.radar.data.length).toFixed(0)}% wet), wind ${sp.toFixed(1)} m/s from ${windFrom(m.u, m.v)}, gust ${f.gust} m/s, vis ${f.vis >= 1000 ? Math.round(f.vis / 1000) + ' km' : f.vis + ' m'}, cloud ${mean(0).toFixed(2)}/${mean(1).toFixed(2)}/${mean(2).toFixed(2)}, lightning ${f.lightning}, motion ${f.motion.u}/${f.motion.v}`;
}

// ---------------------------------------------------------------- poller
function loadCache() {
  try {
    const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (c?.frame && Date.now() - c.frame.t < 3600000) return c.frame;
  } catch {}
  return null;
}
function saveCache(frame) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ saved: new Date().toISOString(), frame }));
  } catch {}
}

export function startWeather(box, onFrame, onStatus = () => {}) {
  const provider = (process.env.WEATHER_PROVIDER || 'live').trim().toLowerCase();
  const preset = (process.env.WEATHER_PRESET || '').trim().toLowerCase();
  const contact = (process.env.WEATHER_CONTACT || '').trim();
  const ua = `dosada-game/1.0 (${contact || 'hobby three.js game'})`;
  const timers = new Set();
  let stopped = false;
  const later = (fn, ms) => {
    if (stopped) return;
    const h = setTimeout(() => {
      timers.delete(h);
      fn();
    }, ms);
    timers.add(h);
  };
  const stop = () => {
    stopped = true;
    for (const h of timers) clearTimeout(h);
  };

  let last = loadCache();
  let seq = last?.seq || 0;
  const emit = (frame, persist = true) => {
    if (!frame || stopped) return;
    last = frame;
    if (persist) saveCache(frame);
    try {
      onFrame(frame);
    } catch (e) {
      console.warn('[weather] onFrame failed:', e.message);
    }
  };

  if (preset) {
    if (!PRESET_NAMES.includes(preset)) console.warn(`[weather] unknown WEATHER_PRESET "${preset}", expected ${PRESET_NAMES.join('|')}`);
    else {
      console.log(`[weather] preset ${preset}, no network`);
      let prev = null;
      const tick = () => {
        const now = Date.now();
        const f = presetFrame(preset, now, ++seq);
        f.drift = nextDrift(prev, now);
        prev = f;
        emit(f, false);
        onStatus({ state: 'live', msg: `Weather preset: ${preset}` });
        later(tick, 60000);
      };
      tick();
      return stop;
    }
  }
  if (provider === 'none') {
    console.log('[weather] off (WEATHER_PROVIDER=none)');
    onStatus({ state: 'off', msg: 'Weather is off' });
    return stop;
  }

  const pollScale = Math.max(0.1, Number(process.env.WEATHER_POLL_MS || 0) / (5 * MIN) || 1);
  const EVERY = { radar: 5 * MIN * pollScale, model: Math.max(15 * MIN, 15 * MIN * pollScale), metar: 10 * MIN * pollScale };
  const st = { radar: null, prevRadar: null, model: null, metar: null, motion: null, errors: {}, fails: { radar: 0, model: 0, metar: 0 } };
  if (last) {
    console.log(`[weather] restored frame ${last.seq} from ${Math.round((Date.now() - last.t) / 60000)} min ago`);
    emit(last, false);
  }
  onStatus({ state: last ? 'live' : 'connecting', msg: 'Fetching weather…' });

  function status() {
    const ok = st.radar || st.model;
    const err = Object.entries(st.errors).map(([k, v]) => `${k}: ${v}`).join('; ');
    onStatus({ state: ok ? 'live' : 'connecting', msg: ok ? (st.radar ? 'Live radar' : 'Model only (radar unavailable)') : 'Weather sources unreachable, retrying…', error: err || undefined });
  }

  function compose() {
    const now = Date.now();
    const radar = st.radar && now - st.radar.t < 45 * MIN ? st.radar : null;
    const f = composeFrame({ radar, model: st.model, metar: st.metar, motion: radar ? st.motion : null, last, seq: seq + 1, now });
    if (!f) return;
    seq++;
    emit(f);
  }

  const jobs = {
    async radar() {
      const t = await latestRadarTime(Date.now(), ua);
      if (t == null) throw new Error('no OPERA composite in the last 45 min');
      if (st.radar && st.radar.t === t) return false;
      const cur = await readRadar(t, ua);
      // first run: also read the previous composite so the rain moves from the start
      let prev = st.radar;
      if (!prev || prev.t !== t - 5 * MIN) prev = await readRadar(t - 5 * MIN, ua).catch(() => null);
      if (prev) {
        const m = estimateMotion(prev.data, cur.data, (t - prev.t) / 1000);
        if (m && Math.hypot(m.u, m.v) < 40) st.motion = st.motion && st.radar ? { u: (st.motion.u + m.u) / 2, v: (st.motion.v + m.v) / 2 } : m;
        else if (!m) st.motion = null;
      }
      st.prevRadar = prev;
      st.radar = cur;
      console.log(`[weather] radar ${new Date(t).toISOString().slice(11, 16)}Z: max ${cur.max} dBZ, ${cur.wet} wet cells, ${((100 * cur.covered) / cur.data.length).toFixed(0)}% covered${st.motion ? `, motion ${st.motion.u.toFixed(1)}/${st.motion.v.toFixed(1)} m/s` : ''}`);
      return true;
    },
    async model() {
      let m = await fetchModel(ua, 'italia_meteo_arpae_icon_2i');
      if (!m.complete) {
        console.warn('[weather] ICON-2I returned nulls, falling back to best_match');
        m = await fetchModel(ua, null);
      }
      st.model = m;
      return true;
    },
    async metar() {
      const m = await fetchMetar(ua);
      const changed = !st.metar || st.metar.raw !== m.raw;
      st.metar = m;
      if (changed) console.log(`[weather] METAR ${m.raw}`);
      return false; // applied at the next radar/model frame
    },
  };

  async function run(name) {
    try {
      const changed = await jobs[name]();
      st.fails[name] = 0;
      delete st.errors[name];
      return changed;
    } catch (e) {
      st.fails[name]++;
      st.errors[name] = e.message;
      console.warn(`[weather] ${name}: ${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ''}`);
      return false;
    }
  }
  function schedule(name) {
    const f = st.fails[name];
    const wait = f ? Math.min(30 * MIN, Math.max(MIN, EVERY[name] / 4) * 2 ** Math.min(f - 1, 5)) : EVERY[name];
    if (f) console.warn(`[weather] ${name} retry in ${Math.round(wait / 1000)}s`);
    later(async () => {
      const changed = await run(name);
      if (changed) compose();
      status();
      schedule(name);
    }, wait);
  }

  // First round together, so the first frame has all three; after that each on its own clock.
  (async () => {
    await run('metar');
    await Promise.all([run('radar'), run('model')]);
    compose();
    status();
    for (const n of ['radar', 'model', 'metar']) schedule(n);
  })().catch((e) => console.warn('[weather]', e.message));
  return stop;
}

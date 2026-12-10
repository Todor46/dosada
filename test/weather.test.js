import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laeaPixel, parseMetar, parseModel, estimateMotion, composeFrame, nextDrift, gridPoints } from '../weather.js';
import * as W from '../src/sim/weather.js';
import { stepPlayer, freshPlayer, EMPTY_INPUT } from '../src/sim/step.js';
import { BBOX } from '../src/geo.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b} (+-${eps})`);

test('LAEA reproduces the OPERA domain corners (3800x4400 px, 1 km)', () => {
  const corners = [
    [-39.5357864125034, 67.02283275830867, 0, 0],
    [-10.434576838640398, 31.746215319325056, 0, 4400],
    [57.81196475014995, 67.62103710275053, 3800, 0],
    [29.421038635578032, 31.98765642330956, 3800, 4400],
  ];
  for (const [lon, lat, col, row] of corners) {
    const p = laeaPixel(lat, lon);
    near(p.col, col, 0.01, 'col');
    near(p.row, row, 0.01, 'row');
  }
});

test('LAEA puts the game bbox on DBZH cols 2648-2677, rows 3439-3462', () => {
  // The brief said rows 3442-3459, but the bbox spans 0.18 deg of latitude (20 km), and the grid is
  // rotated ~7 degrees here, so the corners spread over 24 rows. Verified against the real file's GeoKeys.
  const cols = [],
    rows = [];
  for (const lat of [BBOX.south, BBOX.north])
    for (const lon of [BBOX.west, BBOX.east]) {
      const p = laeaPixel(lat, lon);
      cols.push(Math.floor(p.col));
      rows.push(Math.floor(p.row));
    }
  assert.equal(Math.min(...cols), 2648);
  assert.equal(Math.max(...cols), 2677);
  assert.equal(Math.min(...rows), 3439);
  assert.equal(Math.max(...rows), 3462);
  for (const c of cols) assert.ok(c >= 2648 && c <= 2678);
});

test('dbzToMmh follows Marshall-Palmer', () => {
  near(W.dbzToMmh(20), 0.65, 0.02);
  near(W.dbzToMmh(30), 2.73, 0.05);
  near(W.dbzToMmh(40), 11.5, 0.2);
  near(W.dbzToMmh(50), 48.6, 0.6);
  assert.equal(W.dbzToMmh(0), 0);
  assert.equal(W.dbzToMmh(-10), 0);
  near(W.mmhToDbz(W.dbzToMmh(33)), 33, 1e-9);
});

test('encode/decode round trip, decode idempotent, null stays null', () => {
  const u8 = new Uint8Array(256).map((_, i) => i);
  const wire = { t: 0, radar: { cols: 16, rows: 16, x0: 0, z0: 0, cell: 1000, data: W.encodeRadar(u8) } };
  const f = W.decodeFrame(wire);
  assert.deepEqual([...f.radar.data], [...u8]);
  assert.equal(typeof wire.radar.data, 'string', 'wire frame untouched');
  assert.equal(W.decodeFrame(f), f);
  assert.equal(W.decodeFrame(null), null);
});

function gridFrame(windFn, cloudFn) {
  const G = W.GRID_LAYOUT;
  const wind = [],
    cloud = [];
  for (let j = 0; j < 5; j++)
    for (let i = 0; i < 5; i++) {
      wind.push(...windFn(i, j));
      cloud.push(...cloudFn(i, j));
    }
  return { t: 0, grid: { ...G }, wind, cloud };
}

test('windAt / cloudAt are bilinear on the 5x5 grid', () => {
  const G = W.GRID_LAYOUT;
  const f = gridFrame((i, j) => [i, j * 2], (i, j) => [i / 4, j / 4, 0.5]);
  const w = W.windAt(f, G.x0 + 2 * G.dx, G.z0 + 3 * G.dz);
  near(w.u, 2, 1e-9);
  near(w.v, 6, 1e-9);
  const m = W.windAt(f, G.x0 + 1.5 * G.dx, G.z0 + 0.5 * G.dz);
  near(m.u, 1.5, 1e-9);
  near(m.v, 1, 1e-9);
  const c = W.cloudAt(f, G.x0 + 2.5 * G.dx, G.z0 + 1.5 * G.dz);
  near(c.low, 2.5 / 4, 1e-9);
  near(c.mid, 1.5 / 4, 1e-9);
  near(c.high, 0.5, 1e-9);
  // outside the grid: clamped to the edge
  near(W.windAt(f, -1e6, -1e6).u, 0, 1e-9);
  near(W.windAt(f, 1e6, 1e6).u, 4, 1e-9);
});

test('playWind is 0.15 x wind, capped at 3 m/s, rounded to 0.01', () => {
  const slow = gridFrame(() => [3.333, -1.111], () => [0, 0, 0]);
  assert.deepEqual(W.playWind(slow, 0, 0), { x: 0.5, z: -0.17 });
  const bura = gridFrame(() => [-30, 30], () => [0, 0, 0]);
  const p = W.playWind(bura, 0, 0);
  assert.deepEqual(p, { x: -2.12, z: 2.12 });
  assert.ok(Math.hypot(p.x, p.z) <= 3.001);
  for (const v of [p.x, p.z]) assert.equal(Math.round(v * 100) / 100, v);
});

test('rainAt advects the radar grid by motion x dt', () => {
  const L = { cols: 21, rows: 21, x0: -10000, z0: -10000, cell: 1000 };
  const d = new Uint8Array(L.cols * L.rows);
  d[10 * L.cols + 10] = 32 + 40; // a 40 dBZ blob at (0, 0)
  const f = W.decodeFrame({ t: 1000000, radar: { ...L, data: W.encodeRadar(d) }, motion: { u: 10, v: -5 } });
  near(W.rainAt(f, 0, 0, f.t), W.dbzToMmh(40), 1e-4);
  assert.equal(W.rainAt(f, 3000, 0, f.t), 0);
  const t = f.t + 300000; // 5 min later: blob moved 3 km east, 1.5 km north
  near(W.rainAt(f, 3000, -1500, t), W.dbzToMmh(40), 1e-4);
  assert.equal(W.rainAt(f, 0, 0, t), 0);
  // midpoint between the blob and dry cell: half
  near(W.rainAt(f, 500, 0, f.t), W.dbzToMmh(40) / 2, 1e-4);
  // wire frames work too
  const wire = { ...f, radar: { ...L, data: W.encodeRadar(d) } };
  near(W.rainAt(wire, 0, 0, f.t), W.dbzToMmh(40), 1e-4);
});

test('strikesIn is deterministic and empty without lightning', () => {
  const f = W.decodeFrame(W.presetFrame('storm', Date.UTC(2026, 11, 10, 12), 3));
  const b = Math.floor(f.t / 4000);
  let total = 0;
  for (let k = 0; k < 30; k++) {
    const a = W.strikesIn(f, b + k);
    assert.deepEqual(a, W.strikesIn(f, b + k));
    assert.deepEqual(a, W.strikesIn(W.presetFrame('storm', f.t, 3), b + k), 'wire and decoded agree');
    for (const s of a) {
      assert.ok(s.at >= (b + k) * 4000 && s.at < (b + k + 1) * 4000);
      assert.ok(s.power > 0 && s.power <= 1);
    }
    total += a.length;
  }
  assert.ok(total > 0, 'a storm has strikes');
  assert.deepEqual(W.strikesIn({ ...f, lightning: 0 }, b), []);
  assert.deepEqual(W.strikesIn(W.presetFrame('clear', f.t, 1), b), []);
});

test('everything is safe with a null frame', () => {
  assert.equal(W.rainAt(null, 0, 0, 0), 0);
  assert.deepEqual(W.cloudAt(null, 0, 0), { low: 0, mid: 0, high: 0 });
  assert.deepEqual(W.windAt(null, 0, 0), { u: 0, v: 0 });
  assert.deepEqual(W.playWind(null, 0, 0), { x: 0, z: 0 });
  assert.deepEqual(W.cloudDrift(null, 0), { x: 0, z: 0 });
  assert.deepEqual(W.strikesIn(null, 1), []);
  assert.deepEqual(W.fogRange(undefined), { near: 2500, far: 30000 });
  assert.equal(typeof W.describe(null, 0, 0, 0), 'string');
  assert.equal(W.decodeFrame(null), null);
});

test('fogRange and cloudDrift', () => {
  assert.deepEqual(W.fogRange(30000), { near: 2500, far: 30000 });
  assert.equal(W.fogRange(600).far, 600);
  assert.ok(W.fogRange(600).near < 600);
  const f = { ...gridFrame(() => [2, -1], () => [0, 0, 0]), t: 1000, drift: { x: 10, z: 20 } };
  assert.deepEqual(W.cloudDrift(f, 11000), { x: 30, z: 10 });
  // the server's running integral continues exactly where clients extrapolated to
  assert.deepEqual(nextDrift(f, 11000), W.cloudDrift(f, 11000));
});

test('stepPlayer: unchanged without env, drifts with env', () => {
  const world = { isWater: () => true };
  const inp = { ...EMPTY_INPUT, up: true, left: true };
  const a = freshPlayer(5, 7, 0.3),
    b = freshPlayer(5, 7, 0.3);
  for (let i = 0; i < 100; i++) {
    stepPlayer(a, 0.05, inp, world);
    stepPlayer(b, 0.05, inp, world, undefined);
  }
  assert.deepEqual(a, b);
  // reference values of today's physics (no env), pinned so a refactor can't change them silently
  const c = freshPlayer(0, 0, 0);
  stepPlayer(c, 0.05, { ...EMPTY_INPUT, up: true }, world);
  assert.equal(c.speed, 1);
  assert.equal(c.z, -0.05);
  assert.equal(c.x, 0);

  const d = freshPlayer(5, 7, 0.3);
  const env = { wind: () => ({ x: 2, z: -1 }) };
  for (let i = 0; i < 100; i++) stepPlayer(d, 0.05, inp, world, env);
  near(d.x - a.x, 2 * 5, 1e-6, 'x drift');
  near(d.z - a.z, -1 * 5, 1e-6, 'z drift');
  assert.equal(d.speed, a.speed, 'wind does not change speed');
  // no drift while dead
  const e = freshPlayer(0, 0, 0);
  e.alive = false;
  stepPlayer(e, 0.05, EMPTY_INPUT, world, env);
  assert.deepEqual([e.x, e.z], [0, 0]);
});

test('every preset is a valid frame', () => {
  const t = Date.UTC(2026, 11, 10, 15, 30);
  for (const name of W.PRESET_NAMES) {
    const wire = W.presetFrame(name, t, 7);
    const json = JSON.parse(JSON.stringify(wire));
    assertValidFrame(json);
    assert.equal(json.source, 'preset:' + name);
    assert.equal(json.seq, 7);
    assert.equal(json.t, t);
    assert.deepEqual(W.presetFrame(name, t, 7), wire, 'pure');
  }
  assert.equal(W.presetFrame('nope', t, 1), null);
  const storm = W.decodeFrame(W.presetFrame('storm', t, 1));
  let max = 0;
  for (const v of storm.radar.data) if (v && v < 255) max = Math.max(max, v - 32);
  assert.ok(max >= 45 && max <= 50, 'storm cells reach ~50 dBZ: ' + max);
  const bura = W.presetFrame('bura', t, 1);
  const m = W.meanWind(bura);
  assert.ok(m.u < -8 && m.v > 8, 'bura blows toward the SW');
  assert.equal(W.presetFrame('fog', t, 1).vis, 600);
});

test('preset rain moves consistently with its motion', () => {
  const t = Date.UTC(2026, 11, 10, 15, 30);
  const a = W.decodeFrame(W.presetFrame('rain', t, 1));
  const b = W.decodeFrame(W.presetFrame('rain', t + 120000, 2));
  // b generated at t+2min should equal a advected by 2 min at its cell centres (away from the edges)
  let diff = 0,
    n = 0;
  for (let z = -8000; z <= 8000; z += 1000)
    for (let x = -12000; x <= 12000; x += 1000) {
      diff += Math.abs(W.rainAt(a, x, z, b.t) - W.rainAt(b, x, z, b.t));
      n++;
    }
  assert.ok(diff / n < 0.3, 'mean abs diff mm/h ' + diff / n);
});

function assertValidFrame(f) {
  for (const k of ['seq', 't', 'seed', 'gust', 'vis', 'lightning']) assert.ok(Number.isFinite(f[k]), k);
  assert.ok(f.seed >>> 0 === f.seed);
  const r = f.radar;
  assert.equal(typeof r.data, 'string');
  assert.equal(W.decodeFrame(f).radar.data.length, r.cols * r.rows);
  assert.equal(f.grid.n, 5);
  assert.equal(f.cloud.length, 75);
  assert.equal(f.wind.length, 50);
  for (const c of f.cloud) assert.ok(c >= 0 && c <= 1);
  for (const w of f.wind) assert.ok(Number.isFinite(w));
  assert.ok(Number.isFinite(f.motion.u) && Number.isFinite(f.motion.v));
  assert.ok(Number.isFinite(f.drift.x) && Number.isFinite(f.drift.z));
  assert.ok(f.lightning >= 0 && f.lightning <= 1);
  assert.equal(typeof f.source, 'string');
  assert.equal(typeof f.attribution, 'string');
}

test('METAR parsing: metres, statute miles, gusts, variable wind', () => {
  const live = parseMetar([{ obsTime: 1796923800, wdir: 0, wspd: 0, visib: '6+', rawOb: 'METAR LYTV 101730Z AUTO 00000KT 9999 1500 FEW033/// 05/04 Q1015', clouds: [{ cover: 'FEW', base: 3300 }] }]);
  assert.equal(live.speed, 0);
  assert.equal(live.vis, 30000);
  assert.equal(live.cloud.low, 0.2);
  const g = parseMetar({ wdir: 'VRB', rawOb: 'METAR LYTV 101730Z 04025G38KT 020V080 3000 RA BKN010 OVC030 10/09 Q1002', visib: 1.86, clouds: [{ cover: 'BKN', base: 1000 }, { cover: 'OVC', base: 3000 }] });
  assert.equal(g.dir, 40);
  near(g.speed, 25 * 0.514444, 1e-6);
  near(g.gust, 38 * 0.514444, 1e-6);
  assert.equal(g.vis, 3000);
  assert.equal(g.cloud.low, 1);
  const sm = parseMetar({ wspd: 5, wdir: 'VRB', visib: '2', rawOb: '' });
  assert.equal(sm.dir, null);
  assert.equal(sm.vis, 3218);
  assert.equal(parseMetar([]), null);
});

test('Open-Meteo parsing picks the nearest step and converts wind to toward-vectors', () => {
  const times = ['2026-12-10T17:00', '2026-12-10T17:15', '2026-12-10T17:30'];
  const pt = { minutely_15: { time: times, wind_speed_10m: [1, 10, 2], wind_direction_10m: [0, 45, 0], wind_gusts_10m: [1, 20, 2], cloud_cover_low: [0, 50, 0], cloud_cover_mid: [0, 0, 0], cloud_cover_high: [0, 100, 0], precipitation: [0, 0.5, 0], lightning_potential: [null, null, null] } };
  const m = parseModel(Array(25).fill(pt), Date.UTC(2026, 11, 10, 17, 17));
  assert.equal(m.t, Date.UTC(2026, 11, 10, 17, 15));
  near(m.wind[0], -10 * Math.SQRT1_2, 1e-9); // from NE -> toward west (u < 0)
  near(m.wind[1], 10 * Math.SQRT1_2, 1e-9); // and toward south (v > 0, z = south)
  assert.deepEqual(m.cloud.slice(0, 3), [0.5, 0, 1]);
  assert.equal(m.precip[0], 2); // 0.5 mm per 15 min = 2 mm/h
  assert.equal(m.lpi[0], null);
  assert.ok(m.complete);
  assert.equal(gridPoints().length, 25);
});

test('composeFrame: model-only frame synthesises radar from precipitation; METAR rescales wind', () => {
  const pt = { minutely_15: { time: ['2026-12-10T17:00'], wind_speed_10m: [4], wind_direction_10m: [180], wind_gusts_10m: [8], cloud_cover_low: [10], cloud_cover_mid: [0], cloud_cover_high: [0], precipitation: [1], lightning_potential: [0] } };
  const model = parseModel(Array(25).fill(pt), Date.UTC(2026, 11, 10, 17));
  const metar = parseMetar({ wdir: 180, wspd: 15.55, rawOb: 'METAR LYTV 101700Z 18016KT 5000 RA BKN020 Q1010', clouds: [] });
  const f = composeFrame({ radar: null, model, metar, motion: null, last: null, seq: 1, now: model.t });
  assertValidFrame(f);
  assert.equal(f.source, 'model');
  const d = W.decodeFrame(f);
  near(W.rainAt(d, 0, 0, f.t), 4, 0.5); // 1 mm/15 min = 4 mm/h, back through the dBZ quantisation
  const w = W.windAt(d, 0, 0);
  near(Math.hypot(w.u, w.v), 8, 0.05); // 15.55 kt
  assert.ok(w.v < 0, 'from the south -> toward north (negative z)');
  assert.equal(f.vis, 5000);
  assert.ok(f.cloud[0] >= 0.8, 'rain forces low cloud');
});

test('estimateMotion finds a known shift', () => {
  const L = W.RADAR_LAYOUT;
  const make = (dx, dz) => {
    const d = new Uint8Array(L.cols * L.rows);
    for (let j = 0; j < L.rows; j++)
      for (let i = 0; i < L.cols; i++) {
        const x = i - dx,
          z = j - dz;
        const v = 20 + 15 * Math.sin(x * 0.4) * Math.cos(z * 0.3);
        d[j * L.cols + i] = v > 12 ? Math.round(v) + 32 : 0;
      }
    return d;
  };
  const m = estimateMotion(make(0, 0), make(3, -2), 300);
  near(m.u, 10, 1.5);
  near(m.v, -6.67, 1.5);
  assert.equal(estimateMotion(new Uint8Array(L.cols * L.rows), new Uint8Array(L.cols * L.rows), 300), null);
});

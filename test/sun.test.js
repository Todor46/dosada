import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../src/sim/sun.js';

const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b} (+-${eps})`);
const DEG = Math.PI / 180;
const { lat, lon } = S.BOKA;

// highest sun of a UTC day, sampled every 20 s around noon
function solarNoon(y, m, d) {
  let best = { el: -Infinity };
  for (let t = Date.UTC(y, m, d, 9); t < Date.UTC(y, m, d, 13); t += 20000) {
    const s = S.sunAt(t, lat, lon);
    if (s.el > best.el) best = { ...s, t };
  }
  return best;
}

test('solar noon elevation at the bay: 71.0 deg at the June solstice, 24.1 deg at the December one', () => {
  near(solarNoon(2026, 5, 21).el / DEG, 71.0, 0.7, 'June');
  near(solarNoon(2026, 11, 21).el / DEG, 24.1, 0.7, 'December');
});

test('the sun is due south at local solar noon, east in the morning, west in the afternoon', () => {
  for (const [m, d] of [
    [5, 21],
    [11, 21],
    [2, 20],
  ]) {
    const n = solarNoon(2026, m, d);
    near(n.az / DEG, 180, 1, `noon az ${m + 1}/${d}`);
    // solar noon at 18.64 E is near 10:45 UTC give or take the equation of time
    near((n.t - Date.UTC(2026, m, d, 10, 45)) / 60000, 0, 20, 'noon time (min)');
  }
  const am = S.sunAt(Date.UTC(2026, 5, 21, 6), lat, lon);
  const pm = S.sunAt(Date.UTC(2026, 5, 21, 16), lat, lon);
  assert.ok(am.az > 45 * DEG && am.az < 135 * DEG, 'morning sun in the east');
  assert.ok(pm.az > 225 * DEG && pm.az < 315 * DEG, 'afternoon sun in the west');
});

// Independent check: the "sunrise equation" (Wikipedia; mean anomaly, equation of centre, transit,
// hour angle at -0.833 deg), a different formulation from sun.js's NOAA position + bisection.
function sunriseEquation(y, m, d) {
  const jd = Date.UTC(y, m, d) / 86400000 + 2440587.5; // 0h UTC of the day
  const n = Math.ceil(jd - 2451545 + 0.0008);
  const Js = n - lon / 360;
  const M = (357.5291 + 0.98560028 * Js) % 360;
  const C = 1.9148 * Math.sin(M * DEG) + 0.02 * Math.sin(2 * M * DEG) + 0.0003 * Math.sin(3 * M * DEG);
  const L = (M + C + 180 + 102.9372) % 360;
  const Jt = 2451545 + Js + 0.0053 * Math.sin(M * DEG) - 0.0069 * Math.sin(2 * L * DEG);
  const dec = Math.asin(Math.sin(L * DEG) * Math.sin(23.4397 * DEG));
  const w0 = Math.acos((Math.sin(-0.833 * DEG) - Math.sin(lat * DEG) * Math.sin(dec)) / (Math.cos(lat * DEG) * Math.cos(dec))) / DEG;
  const toMs = (j) => (j - 2440587.5) * 86400000;
  return { rise: toMs(Jt - w0 / 360), set: toMs(Jt + w0 / 360) };
}

test('sunrise and sunset on 2026-12-10 within 4 min of the sunrise equation (about 07:03 and 16:12 CET)', () => {
  const t = S.sunTimes(Date.UTC(2026, 11, 10, 12), lat, lon);
  const ref = sunriseEquation(2026, 11, 10);
  near((t.rise - ref.rise) / 60000, 0, 4, 'sunrise (min)');
  near((t.set - ref.set) / 60000, 0, 4, 'sunset (min)');
  // and in the right place on the clock: 07:03 / 16:12 CET = 06:03 / 15:12 UTC
  near((t.rise - Date.UTC(2026, 11, 10, 6, 3)) / 60000, 0, 6, 'sunrise vs 07:03 CET');
  near((t.set - Date.UTC(2026, 11, 10, 15, 12)) / 60000, 0, 6, 'sunset vs 16:12 CET');
  // the sun is at -0.833 deg at both
  near(S.sunAt(t.rise).el / DEG, S.RISE_EL, 0.01);
  near(S.sunAt(t.set).el / DEG, S.RISE_EL, 0.01);
  // midsummer too
  const j = S.sunTimes(Date.UTC(2026, 5, 21, 12)),
    jr = sunriseEquation(2026, 5, 21);
  near((j.rise - jr.rise) / 60000, 0, 4, 'June sunrise');
  near((j.set - jr.set) / 60000, 0, 4, 'June sunset');
});

test('no sunrise or sunset gives null, not a crash (polar night and day)', () => {
  assert.deepEqual(S.sunTimes(Date.UTC(2026, 11, 21, 12), 80, 15), { rise: null, set: null });
  assert.deepEqual(S.sunTimes(Date.UTC(2026, 5, 21, 12), 80, 15), { rise: null, set: null });
  assert.ok(S.sunAt(Date.UTC(2026, 5, 21, 0), 80, 15).el > 0);
});

test('next sun event', () => {
  const day = Date.UTC(2026, 11, 10);
  assert.equal(S.nextSunEvent(day + 3 * 3600000).kind, 'sunrise');
  assert.equal(S.nextSunEvent(day + 12 * 3600000).kind, 'sunset');
  const late = S.nextSunEvent(day + 20 * 3600000);
  assert.equal(late.kind, 'sunrise');
  assert.ok(late.at > day + 24 * 3600000, 'tomorrow');
});

test('moon phase: known full moons are lit, known new moons dark', () => {
  // eclipses pin the syzygies: total lunar 2026-03-03 11:38 UTC, partial lunar 2026-08-28 04:13,
  // annular solar 2026-02-17 12:12, total solar 2026-08-12 17:46
  for (const t of [Date.UTC(2026, 2, 3, 11, 38), Date.UTC(2026, 7, 28, 4, 13)]) {
    const m = S.moonAt(t, lat, lon);
    assert.ok(m.illum > 0.97, `full ${new Date(t).toISOString()} illum ${m.illum}`);
    near(m.phase, 0.5, 0.02, 'phase');
  }
  for (const t of [Date.UTC(2026, 1, 17, 12, 12), Date.UTC(2026, 7, 12, 17, 46)]) {
    const m = S.moonAt(t, lat, lon);
    assert.ok(m.illum < 0.03, `new ${new Date(t).toISOString()} illum ${m.illum}`);
  }
  // first quarter about 7.4 days after new: half lit, waxing
  const q = S.moonAt(Date.UTC(2026, 1, 17, 12, 12) + 7.38 * 86400000, lat, lon);
  near(q.illum, 0.5, 0.08, 'first quarter illum');
  near(q.phase, 0.25, 0.03, 'first quarter phase');
});

test('moon position: the 2026-08-12 eclipse moon sits on the sun (seen from the bay, low in the west)', () => {
  const t = Date.UTC(2026, 7, 12, 17, 46);
  const m = S.moonAt(t, lat, lon),
    s = S.sunAt(t, lat, lon);
  const a = S.dirFrom(m.az, m.el),
    b = S.dirFrom(s.az, s.el);
  const sep = Math.acos(a.x * b.x + a.y * b.y + a.z * b.z) / DEG;
  assert.ok(sep < 2, `moon-sun separation ${sep.toFixed(2)} deg`);
});

test('dirFrom: north is -z, east is +x, up is +y, unit length', () => {
  const close = (v, x, y, z) => {
    near(v.x, x, 1e-12);
    near(v.y, y, 1e-12);
    near(v.z, z, 1e-12);
  };
  close(S.dirFrom(0, 0), 0, 0, -1);
  close(S.dirFrom(90 * DEG, 0), 1, 0, 0);
  close(S.dirFrom(180 * DEG, 0), 0, 0, 1);
  close(S.dirFrom(270 * DEG, 0), -1, 0, 0);
  close(S.dirFrom(123 * DEG, 90 * DEG), 0, 1, 0);
  const v = S.dirFrom(1.234, 0.4);
  near(Math.hypot(v.x, v.y, v.z), 1, 1e-12);
});

test('deterministic: same time, same sky; no clock or randomness inside', () => {
  const t = Date.UTC(2026, 11, 10, 21, 30);
  const realNow = Date.now,
    realRandom = Math.random;
  Date.now = () => {
    throw new Error('Date.now used');
  };
  Math.random = () => {
    throw new Error('Math.random used');
  };
  try {
    const a = [S.sunAt(t), S.moonAt(t), S.sunTimes(t), S.siderealAngle(t), S.parseTimeOfDay('21:15', t)];
    const b = [S.sunAt(t), S.moonAt(t), S.sunTimes(t), S.siderealAngle(t), S.parseTimeOfDay('21:15', t)];
    assert.deepEqual(a, b);
  } finally {
    Date.now = realNow;
    Math.random = realRandom;
  }
});

test('daylight and nightness curves', () => {
  assert.equal(S.daylight(-20 * DEG), 0);
  assert.equal(S.daylight(-12 * DEG), 0);
  assert.equal(S.daylight(10 * DEG), 1);
  assert.equal(S.daylight(60 * DEG), 1);
  assert.ok(S.daylight(-1 * DEG) > 0.3 && S.daylight(-1 * DEG) < 0.7);
  assert.equal(S.nightness(5 * DEG), 0);
  assert.equal(S.nightness(-10 * DEG), 1);
});

test('Boka local time: CET in winter, CEST in summer, EU switch dates', () => {
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 11, 10, 12)), 3600000);
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 6, 1, 12)), 7200000);
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 2, 29, 0, 59)), 3600000);
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 2, 29, 1, 0)), 7200000);
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 9, 25, 0, 59)), 7200000);
  assert.equal(S.bokaOffsetMs(Date.UTC(2026, 9, 25, 1, 0)), 3600000);
  assert.equal(S.bokaLocalMs(Date.UTC(2026, 11, 10, 9), 22, 0), Date.UTC(2026, 11, 10, 21));
  assert.equal(S.bokaLocalMs(Date.UTC(2026, 6, 1, 9), 12, 0), Date.UTC(2026, 6, 1, 10));
  // 23:30 UTC on 10 Dec is already 11 Dec in Boka
  assert.equal(S.bokaLocalMs(Date.UTC(2026, 11, 10, 23, 30), 6, 30), Date.UTC(2026, 11, 11, 5, 30));
});

test('TIME_OF_DAY parsing and sky time', () => {
  const now = Date.UTC(2026, 11, 10, 9);
  assert.deepEqual(S.parseTimeOfDay(undefined, now), { mode: 'real' });
  assert.deepEqual(S.parseTimeOfDay('', now), { mode: 'real' });
  assert.deepEqual(S.parseTimeOfDay(' REAL ', now), { mode: 'real' });
  assert.deepEqual(S.parseTimeOfDay('22:00', now), { mode: 'fixed', fixedMs: Date.UTC(2026, 11, 10, 21), hhmm: '22:00' });
  assert.deepEqual(S.parseTimeOfDay('6:30', now), { mode: 'fixed', fixedMs: Date.UTC(2026, 11, 10, 5, 30), hhmm: '06:30' });
  assert.deepEqual(S.parseTimeOfDay('+6', now), { mode: 'offset', offsetMs: 6 * 3600000 });
  assert.deepEqual(S.parseTimeOfDay('-3.5', now), { mode: 'offset', offsetMs: -3.5 * 3600000 });
  assert.deepEqual(S.parseTimeOfDay('+12h', now), { mode: 'offset', offsetMs: 12 * 3600000 });
  for (const bad of ['25:00', '12:60', 'noon', '6', '+1000']) {
    const r = S.parseTimeOfDay(bad, now);
    assert.equal(r.mode, 'real', bad);
    assert.ok(r.error, bad);
  }
  assert.equal(S.skyTime({ mode: 'real' }, now), now);
  assert.equal(S.skyTime({ mode: 'fixed', fixedMs: 5 }, now), 5);
  assert.equal(S.skyTime({ mode: 'offset', offsetMs: 1000 }, now), now + 1000);
  assert.equal(S.skyTime(undefined, now), now);
});

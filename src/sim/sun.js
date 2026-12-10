// Sun and moon over the bay, from a timestamp only (no clock, no randomness), so the server, every
// browser and the tests agree. Low-precision formulas: the sun is NOAA's (Meeus ch. 25, ~0.01 deg),
// the moon the Astronomical Almanac's short series (~0.3 deg), plus topocentric parallax.
// Angles out are radians; az is clockwise from north, el is geometric (no refraction).
// Also: the server's TIME_OF_DAY setting and Boka local time (CET/CEST, EU rule).

export const BOKA = { lat: 42.45, lon: 18.64 };
export const RISE_EL = -0.833; // deg: sun's upper limb on the horizon, with standard refraction

const RAD = Math.PI / 180;
const DAY = 86400000;
const HOUR = 3600000;
const wrap360 = (d) => ((d % 360) + 360) % 360;
const sind = (d) => Math.sin(d * RAD);
const cosd = (d) => Math.cos(d * RAD);

const julian = (tMs) => tMs / DAY + 2440587.5;
const centuries = (tMs) => (julian(tMs) - 2451545) / 36525;
// mean sidereal time at Greenwich, degrees
const gmst = (tMs) => {
  const d = julian(tMs) - 2451545;
  const T = d / 36525;
  return wrap360(280.46061837 + 360.98564736629 * d + 0.000387933 * T * T);
};
const obliquity = (T) => 23.439291 - 0.0130042 * T;

// apparent ecliptic longitude of the sun, degrees
function sunLongitude(T) {
  const L0 = wrap360(280.46646 + T * (36000.76983 + T * 0.0003032));
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
  const C = sind(M) * (1.914602 - T * (0.004817 + 0.000014 * T)) + sind(2 * M) * (0.019993 - 0.000101 * T) + sind(3 * M) * 0.000289;
  const omega = 125.04 - 1934.136 * T;
  return { lambda: L0 + C - 0.00569 - 0.00478 * sind(omega), omega };
}

// ecliptic (lambda, beta, deg) -> horizontal { az, el } radians for an observer
function toHorizon(tMs, lambda, beta, eps, lat, lon) {
  const ra = Math.atan2(sind(lambda) * cosd(eps) - Math.tan(beta * RAD) * sind(eps), cosd(lambda));
  const dec = Math.asin(sind(beta) * cosd(eps) + cosd(beta) * sind(eps) * sind(lambda));
  const H = (gmst(tMs) + lon) * RAD - ra;
  const phi = lat * RAD;
  const el = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H) * Math.cos(dec), Math.cos(phi) * Math.sin(dec) - Math.sin(phi) * Math.cos(dec) * Math.cos(H));
  return { az: (az + 2 * Math.PI) % (2 * Math.PI), el };
}

/** Sun position: { az, el } radians, az clockwise from north. */
export function sunAt(tMs, lat = BOKA.lat, lon = BOKA.lon) {
  const T = centuries(tMs);
  const { lambda, omega } = sunLongitude(T);
  return toHorizon(tMs, lambda, 0, obliquity(T) + 0.00256 * cosd(omega), lat, lon);
}

// moon's geocentric ecliptic longitude, latitude (deg) and horizontal parallax (deg)
function moonEcliptic(T) {
  const lambda =
    218.32 + 481267.881 * T + 6.29 * sind(135.0 + 477198.87 * T) - 1.27 * sind(259.3 - 413335.36 * T) + 0.66 * sind(235.7 + 890534.22 * T) + 0.21 * sind(269.9 + 954397.74 * T) - 0.19 * sind(357.5 + 35999.05 * T) - 0.11 * sind(186.5 + 966404.03 * T);
  const beta = 5.13 * sind(93.3 + 483202.02 * T) + 0.28 * sind(228.2 + 960400.89 * T) - 0.28 * sind(318.3 + 6003.15 * T) - 0.17 * sind(217.6 - 407332.21 * T);
  const par = 0.9508 + 0.0518 * cosd(135.0 + 477198.87 * T) + 0.0095 * cosd(259.3 - 413335.36 * T) + 0.0078 * cosd(235.7 + 890534.22 * T) + 0.0028 * cosd(269.9 + 954397.74 * T);
  return { lambda: wrap360(lambda), beta, par };
}

/**
 * Moon position and phase: { az, el } radians (topocentric), phase 0 new .. 0.5 full .. 1,
 * illum = lit fraction of the disc 0..1.
 */
export function moonAt(tMs, lat = BOKA.lat, lon = BOKA.lon) {
  const T = centuries(tMs);
  const m = moonEcliptic(T);
  const h = toHorizon(tMs, m.lambda, m.beta, obliquity(T), lat, lon);
  // parallax lowers the moon by up to ~1 deg seen from the surface
  const el = h.el - Math.asin(sind(m.par) * Math.cos(h.el));
  const elong = wrap360(m.lambda - sunLongitude(T).lambda);
  const cosPsi = cosd(m.beta) * cosd(elong);
  return { az: h.az, el, phase: elong / 360, illum: (1 - cosPsi) / 2 };
}

/** az/el (radians) -> unit vector in world axes: x = east, y = up, z = south (north is -z). */
export function dirFrom(az, el, out = { x: 0, y: 0, z: 0 }) {
  const c = Math.cos(el);
  out.x = c * Math.sin(az);
  out.y = Math.sin(el);
  out.z = -c * Math.cos(az);
  return out;
}

/** Hour angle of the stars: local mean sidereal time in radians (sky rotation about the pole). */
export function siderealAngle(tMs, lon = BOKA.lon) {
  return wrap360(gmst(tMs) + lon) * RAD;
}

const smooth = (a, b, v) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
/** 0 at sun elevation <= -12 deg (nautical dusk), 1 at >= +10 deg, smooth between. el in radians. */
export function daylight(el) {
  return smooth(-12, 10, el / RAD);
}
/** 0 while the sun is up (> +2 deg), 1 once it is below -8 deg: how much of the night look applies. */
export function nightness(el) {
  return 1 - smooth(-8, 2, el / RAD);
}

/**
 * Sunrise and sunset (ms epoch) for the local solar day containing tMs (mean solar midnight to
 * midnight at this longitude, which for Boka is within 15 min of the civil day). The sun's centre at
 * -0.833 deg. null when the sun doesn't cross it that day (polar day or night).
 */
export function sunTimes(tMs, lat = BOKA.lat, lon = BOKA.lon) {
  const shift = (lon / 360) * DAY;
  const start = Math.floor((tMs + shift) / DAY) * DAY - shift;
  const f = (t) => sunAt(t, lat, lon).el / RAD - RISE_EL;
  const STEP = 10 * 60000;
  let rise = null,
    set = null;
  let t0 = start,
    v0 = f(t0);
  for (let t1 = start + STEP; t1 <= start + DAY; t1 += STEP) {
    const v1 = f(t1);
    if ((v0 < 0) !== (v1 < 0)) {
      let a = t0,
        b = t1,
        va = v0;
      while (b - a > 500) {
        const c = (a + b) / 2,
          vc = f(c);
        if ((vc < 0) === (va < 0)) {
          a = c;
          va = vc;
        } else b = c;
      }
      const at = Math.round((a + b) / 2);
      if (v0 < 0 && rise === null) rise = at;
      else if (v0 >= 0 && set === null) set = at;
    }
    t0 = t1;
    v0 = v1;
  }
  return { rise, set };
}

/** The next sunrise or sunset after tMs: { kind: 'sunrise' | 'sunset', at } or null. */
export function nextSunEvent(tMs, lat = BOKA.lat, lon = BOKA.lon) {
  for (let d = 0; d < 3; d++) {
    const s = sunTimes(tMs + d * DAY, lat, lon);
    const evs = [];
    if (s.rise !== null) evs.push({ kind: 'sunrise', at: s.rise });
    if (s.set !== null) evs.push({ kind: 'sunset', at: s.set });
    evs.sort((a, b) => a.at - b.at);
    for (const e of evs) if (e.at > tMs) return e;
  }
  return null;
}

// ------------------------------------------------------------------ Boka local time
// Montenegro keeps CET/CEST: +1 h, +2 h from the last Sunday of March to the last Sunday of
// October, switching at 01:00 UTC (EU rule). Done by hand so the result never depends on a tz database.
function lastSundayUtc(year, month) {
  const last = Date.UTC(year, month + 1, 0, 1); // 01:00 UTC on the last day of the month
  return last - new Date(last).getUTCDay() * DAY;
}
export function bokaOffsetMs(tMs) {
  const y = new Date(tMs).getUTCFullYear();
  return tMs >= lastSundayUtc(y, 2) && tMs < lastSundayUtc(y, 9) ? 2 * HOUR : HOUR;
}
/** ms epoch of hh:mm Boka local time on the Boka calendar day that contains tMs. */
export function bokaLocalMs(tMs, hh, mm = 0) {
  const local = tMs + bokaOffsetMs(tMs);
  const target = Math.floor(local / DAY) * DAY + (hh * 60 + mm) * 60000;
  let t = target - bokaOffsetMs(target - HOUR);
  t = target - bokaOffsetMs(t);
  return t;
}

// ------------------------------------------------------------------ TIME_OF_DAY
/**
 * Parse the server's TIME_OF_DAY: 'real' (default), 'HH:MM' (Boka local time on the day of nowMs,
 * frozen there) or an offset in hours like '+6' / '-3.5'. Returns the setting sent to clients:
 * { mode: 'real' } | { mode: 'fixed', fixedMs, hhmm } | { mode: 'offset', offsetMs }, plus `error`
 * when the text was not understood (and 'real' is used).
 */
export function parseTimeOfDay(str, nowMs) {
  const s = String(str ?? '').trim().toLowerCase();
  if (!s || s === 'real') return { mode: 'real' };
  let m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const hh = Number(m[1]),
      mm = Number(m[2]);
    if (hh < 24 && mm < 60) return { mode: 'fixed', fixedMs: bokaLocalMs(nowMs, hh, mm), hhmm: `${String(hh).padStart(2, '0')}:${m[2]}` };
  }
  m = s.match(/^([+-])(\d{1,3}(?:\.\d+)?)h?$/);
  if (m) {
    const h = Number(m[2]) * (m[1] === '-' ? -1 : 1);
    if (Math.abs(h) <= 240) return { mode: 'offset', offsetMs: Math.round(h * HOUR) };
  }
  return { mode: 'real', error: `TIME_OF_DAY "${str}" not understood (use real, HH:MM or +/-hours)` };
}

/** Sky time from the shared clock and the setting. */
export function skyTime(setting, sharedMs) {
  if (setting?.mode === 'fixed' && Number.isFinite(setting.fixedMs)) return setting.fixedMs;
  if (setting?.mode === 'offset' && Number.isFinite(setting.offsetMs)) return sharedMs + setting.offsetMs;
  return sharedMs;
}

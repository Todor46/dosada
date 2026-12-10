// Day and night: the clear-weather baseline of light, sky and sea for the sun and moon at sky time.
// Sky time is the shared server clock plus the server's TIME_OF_DAY setting (or a local ?time=
// preview), so every player gets the same sun, moon and stars with no extra messages.
// weatherfx.js multiplies this baseline by the weather; at night it never lets it fall below a floor.
import * as THREE from 'three';
import { BOKA, sunAt, moonAt, dirFrom, siderealAngle, daylight, nightness, skyTime, bokaLocalMs, nextSunEvent } from './sim/sun.js';

const DEG = Math.PI / 180;
const RECOMPUTE_MS = 1000; // the sun moves 0.004 deg a second: once a second is smooth
const smooth = (a, b, v) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Keyframes over sun elevation (degrees, ascending). Noon values are the pre-day/night constants:
// sun 2.6, hemi 0.9, exposure 0.6, fog 0xb7cadb, so clear noon looks as it did.
const K_SUN = [
  [-1, 0],
  [2, 0.9],
  [6, 1.7],
  [12, 2.3],
  [20, 2.6],
];
const K_SUN_COLOR = [
  [0, 0xff8040],
  [4, 0xffa868],
  [10, 0xffd4a0],
  [20, 0xfff1dc],
];
const K_HEMI = [
  [-10, 0.68],
  [-4, 0.74],
  [2, 0.84],
  [10, 0.9],
];
const K_HEMI_SKY = [
  [-10, 0x7c94cc],
  [-4, 0x8c9ac8],
  [1, 0xd8b8b0],
  [8, 0xdfe0f0],
  [14, 0xcfe6ff],
];
const K_HEMI_GROUND = [
  [-8, 0x1c2430],
  [2, 0x3a4030],
  [10, 0x3a4a2a],
];
// exposure rises toward the horizon like an eye adapting: the stock sky dims ~10x at sunrise
const K_EXPOSURE = [
  [-10, 0.9],
  [-4, 0.9],
  [0, 1.0],
  [3, 0.95],
  [8, 0.74],
  [15, 0.6],
];
const K_FOG = [
  [-12, 0x22324f],
  [-7, 0x2e4066],
  [-3, 0x56628a],
  [0, 0x8c7f8c],
  [3, 0xc09a88],
  [7, 0xc8b9ac],
  [14, 0xb7cadb],
];
// the sea's own colour (scatter), relative to its daytime 0x0a4152
const K_WATER = [
  [-10, 0.9],
  [-3, 0.9],
  [4, 0.85],
  [12, 1],
];
// sky night floor (linear radiance, added in the sky shader): horizon and zenith
const K_NIGHT_HOR = [
  [-10, [0.045, 0.065, 0.12]],
  [-5, [0.085, 0.1, 0.17]],
  [-1, [0.07, 0.072, 0.11]],
  [2, [0.05, 0.06, 0.1]],
  [7, [0, 0, 0]],
];
const K_NIGHT_ZEN = [
  [-10, [0.012, 0.02, 0.05]],
  [-5, [0.035, 0.055, 0.13]],
  [-1, [0.03, 0.045, 0.1]],
  [2, [0.03, 0.05, 0.11]],
  [7, [0, 0, 0]],
];
// glow on the horizon after sunset / before sunrise, strongest toward the sun
const K_TWILIGHT = [
  [-13, [0, 0, 0]],
  [-9, [0.04, 0.03, 0.06]],
  [-6.5, [0.22, 0.1, 0.05]],
  [-4, [0.45, 0.17, 0.06]],
  [-1.5, [0.5, 0.2, 0.08]],
  [1, [0.25, 0.09, 0.03]],
  [4, [0, 0, 0]],
];

// moonlight: always at least the fill at night, more for a bright, high moon
const MOON_FILL = 0.6;
const MOON_FULL = 0.9;
const C_MOON = new THREE.Color(0x9db6ee);
const C_MOON_GLINT = new THREE.Color(0xc8d6ff);
const C_SUN_GLINT = new THREE.Color(0xfff4e0); // the water's daytime sunColor
// a dim fill from high in the SSE when the moon is down or new, so the night never goes flat
const FILL_DIR = new THREE.Vector3().copy(dirFrom(160 * DEG, 68 * DEG));

function ramp(table, x) {
  if (x <= table[0][0]) return table[0][1];
  for (let i = 1; i < table.length; i++) {
    if (x <= table[i][0]) {
      const a = table[i - 1],
        b = table[i];
      return a[1] + (b[1] - a[1]) * ((x - a[0]) / (b[0] - a[0]));
    }
  }
  return table[table.length - 1][1];
}
// colour keyframes: hex (sRGB, converted once) or [r, g, b] linear
function colorTable(table) {
  return table.map(([x, c]) => [x, Array.isArray(c) ? new THREE.Color().setRGB(c[0], c[1], c[2]) : new THREE.Color(c)]);
}
function rampColor(table, x, out) {
  if (x <= table[0][0]) return out.copy(table[0][1]);
  for (let i = 1; i < table.length; i++) {
    if (x <= table[i][0]) {
      const a = table[i - 1],
        b = table[i];
      return out.copy(a[1]).lerp(b[1], (x - a[0]) / (b[0] - a[0]));
    }
  }
  return out.copy(table[table.length - 1][1]);
}
const T_SUN_COLOR = colorTable(K_SUN_COLOR);
const NOON_SUN = T_SUN_COLOR[T_SUN_COLOR.length - 1][1];
const T_HEMI_SKY = colorTable(K_HEMI_SKY);
const T_HEMI_GROUND = colorTable(K_HEMI_GROUND);
const T_FOG = colorTable(K_FOG);
const T_NIGHT_HOR = colorTable(K_NIGHT_HOR);
const T_NIGHT_ZEN = colorTable(K_NIGHT_ZEN);
const T_TWILIGHT = colorTable(K_TWILIGHT);

const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Podgorica', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** HH:MM in Boka local time. */
export const bokaClock = (tMs) => fmt.format(tMs);

export function createDayNight({ sharedNow }) {
  let setting = { mode: 'real' };
  let preview = null; // local ?time= override: a fixed ms epoch

  // the baseline, rewritten in place (no per-frame allocation)
  const B = {
    t: 0,
    sun: { az: 0, el: 0 },
    moon: { az: 0, el: 0, phase: 0, illum: 0 },
    sunDir: new THREE.Vector3(0, 1, 0),
    moonDir: new THREE.Vector3(0, 1, 0),
    lightDir: new THREE.Vector3(0, 1, 0), // the one directional light: sun by day, moon or fill by night
    glintDir: new THREE.Vector3(0, 1, 0), // the water's highlight: sun, or the moon at night
    light: 2.6,
    lightColor: new THREE.Color(),
    moonLit: 0, // 0..1, how much of the directional light is moonlight
    moonUp: 0, // 0..1, the real moon is up and bright enough to light the bay
    hemi: 0.9,
    hemiColor: new THREE.Color(),
    hemiGround: new THREE.Color(),
    exposure: 0.6,
    fogColor: new THREE.Color(),
    water: 1, // scale of the sea's own colour
    glint: new THREE.Color(), // the water's sunColor
    daylight: 1,
    night: 0,
    // sky shader
    nightHor: new THREE.Color(),
    nightZen: new THREE.Color(),
    twilight: new THREE.Color(),
    moonDisc: 0,
    moonHalo: 0,
    stars: 0,
    starRot: new THREE.Matrix3(),
    // emissive decoration
    windows: 0,
    navLights: 0,
  };
  const pole = new THREE.Vector3().copy(dirFrom(0, BOKA.lat * DEG)); // celestial pole, due north
  const m4 = new THREE.Matrix4();
  const tmp = { x: 0, y: 0, z: 0 };
  let lastAt = -Infinity;
  let evCache = null;

  const skyNow = () => (preview !== null ? preview : skyTime(setting, sharedNow()));

  function compute(t) {
    B.t = t;
    const s = sunAt(t, BOKA.lat, BOKA.lon);
    const m = moonAt(t, BOKA.lat, BOKA.lon);
    B.sun.az = s.az;
    B.sun.el = s.el;
    Object.assign(B.moon, m);
    B.sunDir.copy(dirFrom(s.az, s.el, tmp));
    B.moonDir.copy(dirFrom(m.az, m.el, tmp));
    const el = s.el / DEG;
    const mel = m.el / DEG;
    B.daylight = daylight(s.el);
    B.night = nightness(s.el);

    // directional light: the sun until it is 3 deg down (it is already dark by then), then the moon
    const sunI = ramp(K_SUN, el);
    const moonUp = smooth(0, 12, mel) * smooth(0.05, 0.45, m.illum);
    const moonIn = 1 - smooth(-7, -3, el); // night light fades in through the blue hour
    B.moonUp = moonUp;
    if (el > -3) {
      B.lightDir.copy(B.sunDir);
      B.light = sunI;
      rampColor(T_SUN_COLOR, el, B.lightColor);
      B.moonLit = 0;
    } else {
      // the real moon when it is up and bright, else the high fill; one light either way
      B.lightDir.copy(FILL_DIR).lerp(B.moonDir, moonUp).normalize();
      B.light = moonIn * (MOON_FILL + (MOON_FULL - MOON_FILL) * moonUp * m.illum);
      B.lightColor.copy(C_MOON);
      B.moonLit = moonIn;
    }
    // water highlight: the sun's glitter by day, the moon's path at night
    if (el > -1) {
      // the sun's tint relative to noon, so the clear-noon water keeps its 0xfff4e0
      const k = sunI / 2.6;
      B.glintDir.copy(B.sunDir);
      B.glint.setRGB((B.lightColor.r / NOON_SUN.r) * C_SUN_GLINT.r * k, (B.lightColor.g / NOON_SUN.g) * C_SUN_GLINT.g * k, (B.lightColor.b / NOON_SUN.b) * C_SUN_GLINT.b * k);
    } else {
      B.glintDir.copy(B.moonDir);
      B.glint.copy(C_MOON_GLINT).multiplyScalar(0.55 * m.illum * smooth(0, 6, mel) * moonIn);
    }

    B.hemi = ramp(K_HEMI, el);
    rampColor(T_HEMI_SKY, el, B.hemiColor);
    rampColor(T_HEMI_GROUND, el, B.hemiGround);
    B.exposure = ramp(K_EXPOSURE, el);
    rampColor(T_FOG, el, B.fogColor);
    B.water = ramp(K_WATER, el);

    rampColor(T_NIGHT_HOR, el, B.nightHor);
    rampColor(T_NIGHT_ZEN, el, B.nightZen);
    rampColor(T_TWILIGHT, el, B.twilight);
    // the moon disc: pale by day, bright at night; a faint halo around a bright moon
    B.moonDisc = 0.25 + 2.6 * B.night;
    B.moonHalo = 0.05 * B.night * m.illum * smooth(-2, 3, mel);
    B.stars = 1 - smooth(-12, -5, el);
    // stars turn about the celestial pole with sidereal time (looked up in the rotated frame)
    B.starRot.setFromMatrix4(m4.makeRotationAxis(pole, siderealAngle(t, BOKA.lon)));

    B.windows = 1 - smooth(-6, 3, el);
    B.navLights = 1 - smooth(-5, 3, el);
  }

  return {
    B,
    skyNow,
    /** recompute at most once a second (or right away with force) */
    update(force = false) {
      const now = performance.now();
      if (!force && now - lastAt < RECOMPUTE_MS) return false;
      lastAt = now;
      compute(skyNow());
      return true;
    },
    /** the server's setting from `welcome`: { mode: 'real' | 'fixed' | 'offset', fixedMs?, offsetMs? } */
    setSetting(s) {
      setting = s && typeof s === 'object' ? s : { mode: 'real' };
      evCache = null;
      this.update(true);
    },
    /** local-only preview: 'HH:MM' Boka time today, or null to follow the server again */
    preview(hhmm) {
      const m = String(hhmm || '').match(/^(\d{1,2}):?(\d{2})$/);
      preview = m && Number(m[1]) < 24 && Number(m[2]) < 60 ? bokaLocalMs(sharedNow(), Number(m[1]), Number(m[2])) : null;
      if (hhmm && preview === null) console.warn('daynight: ?time= wants HH:MM, got', hhmm);
      evCache = null;
      this.update(true);
    },
    get setting() {
      return preview !== null ? { mode: 'preview', fixedMs: preview } : setting;
    },
    /** HH:MM at sky time, Boka local */
    clock() {
      return bokaClock(skyNow());
    },
    /** 'sunset 16:12' / 'sunrise 07:02', cached until it passes */
    nextEventText() {
      const t = skyNow();
      if (!evCache || t >= evCache.at || t < evCache.from) {
        const e = nextSunEvent(t, BOKA.lat, BOKA.lon);
        evCache = e ? { ...e, from: t, text: `${e.kind} ${bokaClock(e.at)}` } : { at: t + 3600000, from: t, text: '' };
      }
      return evCache.text;
    },
  };
}

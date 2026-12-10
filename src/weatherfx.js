// Client weather: turns the server's weather frames into sky, light, fog, water, lightning and the
// minimap radar. Everything players should see alike (cloud drift and cover, rain at a spot, fog,
// lightning timing and place, thunder delay) derives only from the frame, sharedNow() and position;
// the only per-client state is light smoothing of what the camera samples.
import * as THREE from 'three';
import { decodeFrame, rainAt, cloudAt, windAt, playWind, fogRange, cloudDrift, strikesIn, presetFrame } from './sim/weather.js';

const MAX_GAP = 20 * 60000; // frames further apart than this aren't interpolated
const CLOUD_UV_PER_M = 2e-6; // sky cloud-plane units per metre of drift: 10 m/s ~ the stock 0.00002/s
const SAMPLE_DT = 0.1; // the frame is sampled at the camera at 10 Hz; per-frame work only smooths
const SMOOTH_T = 1.5; // s, smoothing of sampled values
const REBAKE_LOOK = 0.15;
const REBAKE_MS = 60000;
const BOLT_RANGE = 12000;
const BOLT_SEGS = 16;

const C_OVERCAST_FOG = new THREE.Color(0x9aa3ab);
const C_STORM_FOG = new THREE.Color(0x4f5862);
const C_MIST_FOG = new THREE.Color(0xc2c8cd);
const C_HEMI_GREY = new THREE.Color(0xaab6c2);
const C_SUN_GREY = new THREE.Color(0xdfe3e8);
const C_WATER_GREY = new THREE.Color(0x1b2a29);

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth01 = (v) => {
  v = clamp01(v);
  return v * v * (3 - 2 * v);
};
function hashN(a, b, c) {
  let h = Math.imul(a | 0, 0x2c1b3c6d) ^ Math.imul((b | 0) + 0x297a2d39, 0x85ebca6b) ^ Math.imul((c | 0) - 0x6a09e667, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// ------------------------------------------------------------------ sky shader patch
// The stock Sky scrolls clouds along one fixed diagonal by `time`. We drive position from the shared
// wind drift instead (cloudOffset) and keep `time` only for the billowing. Then a weather grade:
// storm dimming/desaturation, a horizon haze in the fog colour (the sky mesh isn't fogged, so a fog
// bank would otherwise end at a bright horizon line) and a lightning flash.
const SKY_PATCHES = [
  ['uniform float time;', 'uniform float time;\n\t\tuniform vec2 cloudOffset;\n\t\tuniform float wxDim;\n\t\tuniform vec3 wxTint;\n\t\tuniform float wxHaze;\n\t\tuniform vec3 wxFogColor;\n\t\tuniform float wxFlash;'],
  ['cloudUV += time * cloudSpeed;', 'cloudUV += cloudOffset;'],
  [
    'gl_FragColor = vec4( texColor, 1.0 );',
    `// weather grade (linear radiance, before tone mapping)
			float wxLum = dot( texColor, vec3( 0.2126, 0.7152, 0.0722 ) );
			texColor = mix( texColor, wxTint * wxLum, wxDim * 0.85 );
			texColor *= 1.0 - 0.55 * wxDim;
			texColor += wxFlash * vec3( 0.85, 0.9, 1.0 ) * 0.12;
			gl_FragColor = vec4( texColor, 1.0 );`,
  ],
  [
    '#include <colorspace_fragment>',
    `#include <colorspace_fragment>
			// haze in the fog colour, mixed at the same point three mixes scene fog (after tone mapping)
			float wxBand = 0.03 + 0.5 * wxHaze * wxHaze;
			float wxH = wxHaze * ( 1.0 - smoothstep( 0.0, wxBand, max( direction.y, 0.0 ) ) );
			wxH = max( wxH, smoothstep( 0.8, 1.0, wxHaze ) );
			gl_FragColor.rgb = mix( gl_FragColor.rgb, wxFogColor, clamp( wxH, 0.0, 1.0 ) );`,
  ],
];

function patchSky(sky) {
  const m = sky.material;
  let src = m.fragmentShader;
  for (const [from, to] of SKY_PATCHES) {
    if (!src.includes(from)) {
      console.warn(`weather: Sky shader no longer contains "${from}"; cloud drift / storm grade may be missing (three.js changed Sky.js)`);
      continue;
    }
    src = src.replace(from, to);
  }
  m.fragmentShader = src;
  const u = m.uniforms;
  u.cloudOffset = { value: new THREE.Vector2() };
  u.wxDim = { value: 0 };
  u.wxTint = { value: new THREE.Vector3(0.86, 0.9, 0.97) };
  u.wxHaze = { value: 0 };
  u.wxFogColor = { value: new THREE.Color() };
  u.wxFlash = { value: 0 };
  m.needsUpdate = true;
}

// ------------------------------------------------------------------ sampling
function sampleInto(o, F, x, z, now) {
  o.rain = rainAt(F, x, z, now);
  const c = cloudAt(F, x, z);
  o.low = c.low;
  o.mid = c.mid;
  o.high = c.high;
  const w = windAt(F, x, z);
  o.u = w.u;
  o.v = w.v;
  o.gust = F?.gust || 0;
  o.vis = F && Number.isFinite(F.vis) ? F.vis : 30000;
  o.lightning = F?.lightning || 0;
}
const blank = () => ({ rain: 0, low: 0, mid: 0, high: 0, u: 0, v: 0, gust: 0, vis: 30000, lightning: 0 });

// cloudDrift is linear in time, so cache its origin and rate per frame and evaluate without allocating
const driftCache = new WeakMap();
function driftOf(F) {
  let d = driftCache.get(F);
  if (!d) {
    const a = cloudDrift(F, F.t),
      b = cloudDrift(F, F.t + 1000);
    d = { t: F.t, x: a.x, z: a.z, vx: b.x - a.x, vz: b.z - a.z };
    driftCache.set(F, d);
  }
  return d;
}

// dBZ -> translucent radar colour [dBZ, r, g, b, alpha 0..1]. Nothing below 15 dBZ; light rain is a
// faint blue wash, moderate stays under ~0.3, only >= 40 dBZ cores turn yellow/orange/red (max ~0.45),
// so the coastline, boats and rings stay readable on the minimap under any rain.
const RADAR_STOPS = [
  [15, 120, 190, 255, 0.1],
  [25, 70, 140, 245, 0.18],
  [35, 60, 175, 200, 0.28],
  [40, 250, 210, 30, 0.36],
  [46, 249, 115, 22, 0.42],
  [52, 230, 30, 40, 0.45],
];
const RADAR_LUT = new Uint8ClampedArray(256 * 4);
for (let v = 1; v < 255; v++) {
  const dbz = v - 32;
  if (dbz < 15) continue;
  let i = 0;
  while (i < RADAR_STOPS.length - 1 && dbz >= RADAR_STOPS[i + 1][0]) i++;
  const a = RADAR_STOPS[i],
    b = RADAR_STOPS[Math.min(i + 1, RADAR_STOPS.length - 1)];
  const t = b === a ? 0 : clamp01((dbz - a[0]) / (b[0] - a[0]));
  for (let c = 0; c < 3; c++) RADAR_LUT[v * 4 + c] = lerp(a[c + 1], b[c + 1], t);
  RADAR_LUT[v * 4 + 3] = Math.round(255 * lerp(a[4], b[4], t));
}

export function createWeather({ scene, renderer, camera, sky, water, sunLight, hemiLight, pmrem, envScene, sharedNow, audio }) {
  patchSky(sky);
  const su = sky.material.uniforms;
  const wu = water.material.uniforms;
  const base = {
    sun: sunLight.intensity,
    sunColor: sunLight.color.clone(),
    hemi: hemiLight.intensity,
    hemiColor: hemiLight.color.clone(),
    exposure: renderer.toneMappingExposure,
    fogColor: scene.fog.color.clone(),
    turbidity: su.turbidity.value,
    rayleigh: su.rayleigh.value,
    mie: su.mieCoefficient.value,
    waterColor: wu.waterColor.value.clone(),
    waterSun: wu.sunColor.value.clone(),
    distortion: wu.distortionScale.value,
    size: wu.size.value,
  };

  // One extra light, created once: the light count never changes at runtime (that recompiles shaders).
  const bolt = new THREE.DirectionalLight(0xdfe6ff, 0);
  scene.add(bolt);

  // A single pre-allocated bolt strip, rebuilt in place on each close strike.
  const boltPos = new Float32Array((BOLT_SEGS + 1) * 2 * 3);
  const boltGeo = new THREE.BufferGeometry();
  boltGeo.setAttribute('position', new THREE.BufferAttribute(boltPos, 3));
  const idx = [];
  for (let i = 0; i < BOLT_SEGS; i++) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 1, i * 2 + 3, i * 2 + 2);
  boltGeo.setIndex(idx);
  const boltMat = new THREE.MeshBasicMaterial({ color: 0xeef2ff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, side: THREE.DoubleSide, toneMapped: false });
  const boltMesh = new THREE.Mesh(boltGeo, boltMat);
  boltMesh.frustumCulled = false;
  boltMesh.visible = false;
  scene.add(boltMesh);

  // ---------------------------------------------------------------- environment map
  let envRT = null;
  let bakeLook = 0;
  let bakeAt = -Infinity;
  let bakes = 0;
  function bake() {
    const flash = su.wxFlash.value;
    su.wxFlash.value = 0;
    // a render target gets linear output, as three does for the fog uniform there
    scene.fog.color.getRGB(su.wxFogColor.value, THREE.LinearSRGBColorSpace);
    envScene.add(sky);
    const rt = pmrem.fromScene(envScene);
    scene.add(sky);
    su.wxFlash.value = flash;
    scene.fog.color.getRGB(su.wxFogColor.value, renderer.outputColorSpace);
    if (envRT) envRT.dispose();
    envRT = rt;
    scene.environment = rt.texture;
    bakeAt = performance.now();
    bakes++;
  }
  bake();

  // ---------------------------------------------------------------- frames
  let prev = null,
    next = null,
    serverFrame = null,
    forced = null,
    forcedName = null;
  let snap = true;
  const env = { wind: (x, z) => playWind(serverFrame, x, z) };

  function setFrame(f) {
    f = decodeFrame(f || null);
    serverFrame = f; // gameplay wind switches the moment a frame arrives, like on the server
    if (!f) {
      prev = next = null;
      return;
    }
    if (next && f.seq === next.seq && f.t === next.t) next = f;
    else {
      if (!next) snap = true;
      prev = next;
      next = f;
    }
  }

  // Frames being shown: A -> B at u. One frame interval behind the newest data, so every client is
  // inside the same interval and changes are spread over it.
  let A = null,
    B = null,
    u = 1;
  function pickFrames(now) {
    if (forced) {
      A = B = forced;
      u = 1;
      return;
    }
    B = next;
    const I = next && prev ? next.t - prev.t : 0;
    if (!prev || !(I > 0) || I > MAX_GAP) {
      A = next;
      u = 1;
      return;
    }
    A = prev;
    u = clamp01((now - next.t) / I);
  }
  // Lightning, radar and HUD text use one frame, not a blend, so they stay identical across clients.
  const shownFrame = () => (u < 0.5 ? A : B);

  // ---------------------------------------------------------------- per-camera state
  const sa = blank(),
    sb = blank();
  const tgt = { rain: 0, low: 0, mid: 0, high: 0, u: 0, v: 0, gust: 0, vis: 30000, lightning: 0, effVis: 30000, fogNear: 2500, fogFar: 30000 };
  const local = { rain: 0, cloud: 0, low: 0, wind: { u: 0, v: 0, speed: 0 }, gust: 0, vis: 30000, storm: 0 };
  const sm = { mid: 0, high: 0, lightning: 0, fogNear: 2500, fogFar: 30000, size: base.size };
  let sampleT = 0;
  let waterTimeScale = 0.6;
  const fogBase = base.fogColor.clone();
  const fogTarget = base.fogColor.clone();

  function sample(x, z, now) {
    sampleInto(sa, A, x, z, now);
    if (B === A) Object.assign(sb, sa);
    else sampleInto(sb, B, x, z, now);
    for (const k in sa) tgt[k] = lerp(sa[k], sb[k], u);
    tgt.vis = Math.exp(lerp(Math.log(Math.max(50, sa.vis)), Math.log(Math.max(50, sb.vis)), u));
    // fog: visibility, shortened further by heavy rain
    tgt.effVis = Math.min(tgt.vis, lerp(30000, 12000 / (1 + tgt.rain / 4), smooth01(tgt.rain)));
    const fr = fogRange(tgt.effVis);
    tgt.fogNear = fr.near;
    tgt.fogFar = fr.far;
  }

  // ---------------------------------------------------------------- lightning
  const pending = [];
  const firedAt = new Float64Array(16),
    firedX = new Float64Array(16);
  let firedI = 0;
  let lastBucket = null,
    lastLF = undefined;
  const pulseT = new Float32Array(4),
    pulseA = new Float32Array(4);
  let pulses = 0,
    strikeStart = -1e15,
    strikeGain = 0,
    strikeNear = 0;
  let flash = 0;

  function queue(list) {
    for (const s of list) pending.push(s);
  }
  function fire(s, camX, camZ) {
    for (let i = 0; i < 16; i++) if (firedAt[i] === s.at && firedX[i] === s.x) return;
    firedAt[firedI] = s.at;
    firedX[firedI] = s.x;
    firedI = (firedI + 1) & 15;
    const dx = s.x - camX,
      dz = s.z - camZ;
    const d = Math.hypot(dx, dz);
    // pulse pattern from the strike itself (same on every client): a leader and 1-3 return strokes
    const ax = Math.round(s.x),
      az = Math.round(s.z),
      at = Math.floor(s.at / 7);
    pulses = 2 + Math.floor(hashN(ax, az, at) * 3);
    let tt = 0;
    for (let i = 0; i < pulses; i++) {
      pulseT[i] = tt;
      pulseA[i] = i === 0 ? 1 : 0.35 + 0.6 * hashN(ax + i, az, at + 1);
      tt += 0.05 + 0.14 * hashN(ax, az + i, at + 2);
    }
    strikeStart = s.at;
    strikeNear = clamp01(1.15 - d / 15000);
    strikeGain = (s.power ?? 0.7) * Math.max(0.12, strikeNear);
    bolt.position.set(dx, Math.max(1500, d * 0.4), dz).normalize().multiplyScalar(1000);
    // bolt strip: a jagged random walk from cloud base to the sea, broadside to the camera
    boltMesh.visible = false;
    if (d < BOLT_RANGE && d > 200) {
      const w = Math.max(4, d * 0.0025);
      const sx = (-dz / d) * w,
        sz = (dx / d) * w;
      let px = s.x,
        pz = s.z;
      const top = 1300 + 400 * hashN(ax, az, at + 3);
      for (let i = 0; i <= BOLT_SEGS; i++) {
        const y = top * (1 - i / BOLT_SEGS);
        if (i > 0) {
          px += (hashN(ax + i, az, at + 4) - 0.5) * 160;
          pz += (hashN(ax, az + i, at + 5) - 0.5) * 160;
        }
        const k = i * 6;
        boltPos[k] = px - sx;
        boltPos[k + 1] = y;
        boltPos[k + 2] = pz - sz;
        boltPos[k + 3] = px + sx;
        boltPos[k + 4] = y;
        boltPos[k + 5] = pz + sz;
      }
      boltGeo.attributes.position.needsUpdate = true;
      boltMesh.visible = true;
    }
    if (audio?.thunder) setTimeout(() => audio.thunder(d), (d / 343) * 1000);
  }
  function stepLightning(now, camX, camZ) {
    const LF = shownFrame();
    if (LF !== lastLF) {
      pending.length = 0;
      lastLF = LF;
      lastBucket = null;
    }
    const b = Math.floor(now / 4000);
    if (LF && b !== lastBucket) {
      if (lastBucket === null || b !== lastBucket + 1) queue(strikesIn(LF, b - 1));
      queue(strikesIn(LF, b));
      lastBucket = b;
    }
    for (let i = pending.length - 1; i >= 0; i--) {
      const s = pending[i];
      if (now < s.at) continue;
      pending.splice(i, 1);
      if (now - s.at < 1500) fire(s, camX, camZ); // don't replay strikes from before we were looking
    }
    const age = (now - strikeStart) / 1000;
    let v = 0;
    if (age >= 0 && age < 2) for (let i = 0; i < pulses; i++) if (age >= pulseT[i]) v += pulseA[i] * Math.exp(-(age - pulseT[i]) / 0.085);
    flash = v * strikeGain;
    bolt.intensity = flash * 6;
    boltMat.opacity = clamp01(v * 1.3) * (0.4 + 0.6 * strikeNear);
    if (boltMesh.visible && age > 1.5) boltMesh.visible = false;
  }

  // ---------------------------------------------------------------- radar for the minimap
  const radar = { canvas: null, x0: 0, z0: 0, w: 0, h: 0, dx: 0, dz: 0 };
  let radarOf = null;
  function radarCanvas() {
    const F = shownFrame();
    const r = F?.radar;
    if (!r || !(r.data instanceof Uint8Array)) return null;
    if (radarOf !== F) {
      radarOf = F;
      if (!radar.canvas) radar.canvas = document.createElement('canvas');
      const c = radar.canvas;
      c.width = r.cols;
      c.height = r.rows;
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(r.cols, r.rows);
      const p = img.data;
      for (let k = 0; k < r.data.length; k++) {
        const v = r.data[k] * 4;
        p[k * 4] = RADAR_LUT[v];
        p[k * 4 + 1] = RADAR_LUT[v + 1];
        p[k * 4 + 2] = RADAR_LUT[v + 2];
        p[k * 4 + 3] = RADAR_LUT[v + 3];
      }
      ctx.putImageData(img, 0, 0);
      // cell (i, j) is centred on (x0 + i*cell, z0 + j*cell), so the image starts half a cell earlier
      radar.x0 = r.x0 - r.cell / 2;
      radar.z0 = r.z0 - r.cell / 2;
      radar.w = r.cols * r.cell;
      radar.h = r.rows * r.cell;
    }
    const dt = (sharedNow() - F.t) / 1000;
    radar.dx = (F.motion?.u || 0) * dt;
    radar.dz = (F.motion?.v || 0) * dt;
    return radar;
  }

  // ---------------------------------------------------------------- per frame
  function update(dt, camX, camZ) {
    const now = sharedNow();
    pickFrames(now);
    sampleT -= dt;
    if (sampleT <= 0 || snap) {
      sampleT = SAMPLE_DT;
      sample(camX, camZ, now);
    }
    const k = snap ? 1 : 1 - Math.exp(-dt / SMOOTH_T);
    local.rain += (tgt.rain - local.rain) * k;
    local.low += (tgt.low - local.low) * k;
    sm.mid += (tgt.mid - sm.mid) * k;
    sm.high += (tgt.high - sm.high) * k;
    local.wind.u += (tgt.u - local.wind.u) * k;
    local.wind.v += (tgt.v - local.wind.v) * k;
    local.wind.speed = Math.hypot(local.wind.u, local.wind.v);
    local.gust += (tgt.gust - local.gust) * k;
    local.vis = Math.exp(Math.log(local.vis) + (Math.log(tgt.vis) - Math.log(local.vis)) * k);
    sm.lightning += (tgt.lightning - sm.lightning) * k;
    local.cloud = 1 - (1 - local.low) * (1 - 0.7 * sm.mid) * (1 - 0.4 * sm.high);
    const cloud = local.cloud;
    const rain = local.rain;
    const rainK = smooth01(rain);
    local.storm = clamp01(Math.max((rain - 3) / 20, sm.lightning * cloud * 0.9));
    const storm = local.storm;

    sm.fogNear += (tgt.fogNear - sm.fogNear) * k;
    sm.fogFar += (tgt.fogFar - sm.fogFar) * k;
    scene.fog.near = sm.fogNear;
    scene.fog.far = sm.fogFar;
    const mist = clamp01(1 - sm.fogFar / 6000) * (1 - storm);
    fogTarget.copy(base.fogColor).lerp(C_OVERCAST_FOG, cloud * 0.85).lerp(C_STORM_FOG, storm * 0.85).lerp(C_MIST_FOG, mist * 0.7);
    fogBase.lerp(fogTarget, k);

    // lightning (needs frames picked; adds to fog, sky, hemi light below)
    stepLightning(now, camX, camZ);
    scene.fog.color.copy(fogBase).multiplyScalar(1 + flash * 0.6);
    // three hands fog colour to shaders in the output colour space (fog mixes after encoding); match it
    scene.fog.color.getRGB(su.wxFogColor.value, renderer.outputColorSpace);

    // sky
    su.time.value = (now / 1000) % 100000;
    let ox = 0,
      oz = 0;
    if (A && B) {
      const da = driftOf(A),
        db = driftOf(B);
      const ax = da.x + (da.vx * (now - da.t)) / 1000,
        az = da.z + (da.vz * (now - da.t)) / 1000;
      const bx = db.x + (db.vx * (now - db.t)) / 1000,
        bz = db.z + (db.vz * (now - db.t)) / 1000;
      ox = lerp(ax, bx, u);
      oz = lerp(az, bz, u);
    }
    // clouds move with the wind: at a fixed view direction we see air that was upwind
    su.cloudOffset.value.set(-ox * CLOUD_UV_PER_M, -oz * CLOUD_UV_PER_M);
    const over = Math.pow(cloud, 1.5);
    su.cloudCoverage.value = 0.05 + 0.9 * cloud;
    su.cloudDensity.value = 0.35 + 0.55 * clamp01(0.6 * cloud * cloud + 0.6 * rainK);
    su.cloudElevation.value = 0.5 + 0.35 * local.low;
    // flatter, greyer scattering under cloud; mie goes DOWN: its sun aureole would glare through the
    // deck and, untonemapped in the water's mirror pass, turn the sea white
    su.turbidity.value = lerp(base.turbidity, 8, over);
    su.rayleigh.value = lerp(base.rayleigh, 0.6, over);
    su.mieCoefficient.value = lerp(base.mie, 0.0015, over);
    const dim = clamp01(0.75 * over + 0.35 * storm);
    su.wxDim.value = dim;
    su.wxHaze.value = Math.max(Math.pow(clamp01((28000 - sm.fogFar) / 25000), 0.8), 0.25 * cloud);
    su.wxFlash.value = flash;
    // the sun disc punches through even thick cloud (and glints off the water), so fade it out
    su.showSunDisc.value = 1 - smooth01((cloud - 0.3) / 0.5);

    // light
    sunLight.intensity = base.sun * (1 - 0.8 * cloud) * (1 - 0.25 * storm);
    sunLight.color.copy(base.sunColor).lerp(C_SUN_GREY, cloud);
    hemiLight.intensity = lerp(base.hemi, 0.55, Math.max(cloud, storm)) + flash * 1.6;
    hemiLight.color.copy(base.hemiColor).lerp(C_HEMI_GREY, cloud);
    renderer.toneMappingExposure = base.exposure - 0.06 * cloud - 0.12 * storm;

    // water
    const sea = clamp01((local.wind.speed + 0.3 * local.gust) / 20);
    wu.distortionScale.value = base.distortion + 3.4 * sea;
    // `size` rescales the wave pattern about the world origin, so far from it a fast change makes
    // the sea slide; let it follow slowly (sea state builds slowly anyway)
    const sizeT = base.size - 1.3 * sea;
    if (snap) sm.size = sizeT;
    else sm.size += Math.max(-0.0005 * dt, Math.min(0.0005 * dt, sizeT - sm.size));
    wu.size.value = sm.size;
    waterTimeScale = 0.6 + 1.0 * sea;
    wu.waterColor.value.copy(base.waterColor).lerp(C_WATER_GREY, cloud * 0.8);
    wu.sunColor.value.copy(base.waterSun).multiplyScalar((1 - 0.85 * cloud) * (1 - 0.3 * storm) + flash * 0.5);

    // environment map: only when the look moved a lot, at most once a minute (first frame exempt)
    const look = 0.5 * (cloud + dim);
    if (Math.abs(look - bakeLook) > REBAKE_LOOK && (bakes === 1 || performance.now() - bakeAt > REBAKE_MS)) {
      bakeLook = look;
      bake();
    }
    snap = false;
  }

  // debug: a strike at world (x, z) right now (local only)
  function strike(x, z, power = 1) {
    fire({ x, z, at: sharedNow(), power }, camera.position.x, camera.position.z);
  }

  // Local-only preview: a preset name, or (debug) a whole frame object; null goes back to the server.
  function force(name) {
    if (!name) {
      forced = forcedName = null;
    } else if (typeof name === 'object') {
      forced = decodeFrame(name);
      forcedName = 'test';
    } else {
      const f = presetFrame(name, sharedNow(), 0);
      if (!f) {
        console.warn('weather: unknown preset', name);
        return;
      }
      forced = decodeFrame(f);
      forcedName = name;
    }
    snap = true;
  }

  return {
    setFrame,
    update,
    local,
    env,
    radarCanvas,
    force,
    strike,
    get waterTimeScale() {
      return waterTimeScale;
    },
    /** the single frame behind HUD text, radar and lightning */
    get frame() {
      return shownFrame();
    },
    /** LIVE / MODEL / preset name */
    get source() {
      if (forcedName) return forcedName.toUpperCase();
      const s = shownFrame()?.source || '';
      return s === 'live' ? 'LIVE' : s === 'model' ? 'MODEL' : s.startsWith('preset:') ? s.slice(7).toUpperCase() : s.toUpperCase();
    },
    get flash() {
      return flash;
    },
    get state() {
      return { seq: B?.seq ?? null, source: B?.source ?? null, forced: forcedName, u, prevSeq: A?.seq ?? null, fog: { near: scene.fog.near, far: scene.fog.far }, bakes, waterTimeScale, pending: pending.length };
    },
  };
}

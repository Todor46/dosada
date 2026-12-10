// Boat meshes posed from server snapshots. Steering runs on the server.
import * as THREE from 'three';
import { makeBoatMesh, makeLabel, charBoat, navLightSpots, NAV_COLORS } from './models.js';
import { hpBars, hpColor } from './sim/boatdata.js';
import { rand } from './geo.js';

export class BoatPuppets {
  constructor(scene, fx) {
    this.scene = scene;
    this.fx = fx;
    this.boats = new Map();
    this.goalId = null; // the current mode's target boat, if any
    this.nav = makeNavLights(scene);
  }

  /** 0 by day .. 1 at night: navigation lights; pixelHeight is the canvas height in device pixels */
  setNight(level, pixelHeight) {
    this.nav.level = level;
    if (pixelHeight) this.nav.pixelHeight = pixelHeight;
  }

  apply(list, dt, camera) {
    const now = performance.now();
    const seen = new Set();
    for (const s of list) {
      seen.add(s.id);
      let b = this.boats.get(s.id);
      if (!b) b = this.create(s);
      const wasAlive = b.alive;
      b.x = s.x;
      b.z = s.z;
      b.h = s.h;
      b.hp = s.hp;
      b.maxHp = s.maxHp || b.maxHp;
      b.speed = s.speed || 0;
      b.name = s.name || b.name;
      b.age = s.age || 0;
      b.live = !!s.live;
      b.kind = s.kind;
      b.smuggler = !!s.smuggler; // a stolen boat whose smuggler just blew his cover
      if (wasAlive && !s.alive) this.beginSink(b);
      b.alive = !!s.alive;
      if (!b.alive) {
        if (s.sinkT > b.sinkT) b.sinkT = s.sinkT;
        this.poseSink(b, dt);
      } else {
        this.poseLive(b, now, dt);
      }
      this.updateLabel(b, camera, now);
    }
    for (const [id, b] of this.boats) if (!seen.has(id)) this.remove(b);
    this.nav.update(this.boats, camera);
  }

  create(s) {
    const len = s.len || 12;
    const beam = s.beam || 4;
    const { group, top, lights } = makeBoatMesh(s.kind, len, beam);
    const b = {
      id: s.id,
      kind: s.kind,
      name: s.name || '',
      live: !!s.live,
      len,
      beam,
      top: s.top || top,
      maxHp: s.maxHp || 3,
      hp: s.hp,
      mesh: group,
      lights,
      x: s.x,
      z: s.z,
      h: s.h,
      speed: s.speed || 0,
      alive: s.alive !== false,
      sinkT: s.sinkT || 0,
      sinkRoll: 1,
      sinkPitch: 0,
      wakeAcc: 0,
      phase: phaseOf(s.id),
      age: s.age || 0,
      label: null,
      labelKey: '',
      navSpots: navLightSpots(s.kind, len, beam, s.top || top),
    };
    this.boats.set(b.id, b);
    this.scene.add(group);
    if (!b.alive) this.beginSink(b);
    return b;
  }

  beginSink(b) {
    b.sinkRoll = rand(-1, 1) > 0 ? 1 : -1;
    b.sinkPitch = rand(-1, 1);
    charBoat(b.mesh);
    if (b.label) b.label.visible = false;
    b.labelKey = '';
  }

  poseLive(b, now, dt) {
    const bob = Math.sin(now * 0.0011 + b.phase) * 0.12 * Math.min(1, 12 / b.len);
    b.mesh.position.set(b.x, bob, b.z);
    b.mesh.rotation.y = -b.h;
    b.mesh.rotation.x = (Math.sin(now * 0.0009 + b.phase) * 0.6) / b.len + Math.min(0.08, b.speed * 0.004);
    b.mesh.rotation.z = (Math.sin(now * 0.0013 + b.phase * 2) * 0.8) / b.len;
    if (b.lights) {
      const on = Math.floor(now / 180) % 2 === 0;
      b.lights[0].visible = on;
      b.lights[1].visible = !on;
    }
    if (b.speed > 1) {
      b.wakeAcc += dt * (2 + b.speed * 0.6);
      const fx = Math.sin(b.h),
        fz = -Math.cos(b.h);
      while (b.wakeAcc > 1) {
        b.wakeAcc -= 1;
        const side = Math.random() < 0.5 ? -1 : 1;
        this.fx.foam(b.x - fx * b.len * 0.5 + fz * side * b.beam * 0.3, b.z - fz * b.len * 0.5 - fx * side * b.beam * 0.3, b.beam * 0.6, 0.55, -fz * side * 1.5, fx * side * 1.5);
        if (Math.random() < 0.4) this.fx.foam(b.x + fx * b.len * 0.45, b.z + fz * b.len * 0.45, b.beam * 0.4, 0.4, fz * side * 2, -fx * side * 2);
      }
    }
  }

  poseSink(b, dt) {
    b.sinkT += dt;
    const t = b.sinkT;
    b.mesh.position.set(b.x, -Math.pow(t, 1.4) * (0.25 + b.top * 0.03), b.z);
    b.mesh.rotation.y = -b.h;
    b.mesh.rotation.z += b.sinkRoll * dt * 0.08;
    b.mesh.rotation.x += b.sinkPitch * dt * 0.05;
    if (t < 7 && Math.random() < 0.7) this.fx.burn(b.x + rand(-0.3, 0.3) * b.len, Math.max(0.5, b.mesh.position.y + b.top * 0.6), b.z + rand(-0.3, 0.3) * b.len, Math.min(3, b.len / 15 + 0.5));
    if (t < 12 && Math.random() < 0.3) this.fx.foam(b.x + rand(-0.5, 0.5) * b.len, b.z + rand(-0.5, 0.5) * b.len, b.beam, 0.6);
  }

  updateLabel(b, camera) {
    const d = Math.hypot(camera.position.x - b.x, camera.position.z - b.z);
    const goal = b.id === this.goalId;
    const show = goal || b.smuggler ? d < 8000 : b.live ? d < 4000 : d < 900;
    if (!show) {
      if (b.label) b.label.visible = false;
      return;
    }
    const baseTxt = b.live ? (b.age > 600 ? `AIS · last seen ${Math.round(b.age / 60)} min ago` : 'LIVE AIS') : b.kind === 'police' ? 'Harbour police' : 'simulated';
    const ageTxt = b.smuggler ? '🚨 SMUGGLER' : goal ? '🎯 TARGET · ' + baseTxt : baseTxt;
    const bars = hpBars(b.hp, b.maxHp);
    const key = b.name + '|' + ageTxt + '|' + b.alive + '|' + bars;
    if (key !== b.labelKey) {
      if (b.label) {
        b.mesh.remove(b.label);
        b.label.userData.dispose();
      }
      const accent = !b.alive ? '#f87171' : goal || b.smuggler ? '#f43f5e' : b.live ? '#4ade80' : b.kind === 'police' ? '#60a5fa' : '#fbbf24';
      b.label = makeLabel(b.alive ? b.name : `${b.name} (sunk)`, ageTxt, accent, { filled: bars, color: hpColor(b.hp, b.maxHp) });
      b.label.position.set(0, b.top + 3, 0);
      b.mesh.add(b.label);
      b.labelKey = key;
    }
    b.label.visible = b.alive;
  }

  remove(b) {
    this.boats.delete(b.id);
    this.scene.remove(b.mesh);
    if (b.label) b.label.userData.dispose();
    b.mesh.traverse((o) => o.isMesh && o.geometry && o.geometry.dispose());
  }
}

// All boats' navigation lights as one Points draw call, rewritten in place each frame. Screen-size
// dots (never under ~2.5 px, so a far boat still shows), visible only inside each light's arc,
// thinned by fog, additive and not tone mapped so they read as lights against a dark bay.
const NAV_MAX = 1200;
const NAV_VERT = /* glsl */ `
  attribute vec3 aColor;
  attribute vec3 aFace; // xy: the way the light faces (world x, z), z: cos of its half arc
  uniform float uLevel;
  uniform float uPx;
  uniform float uFogNear;
  uniform float uFogFar;
  varying vec3 vCol;
  varying float vA;
  void main() {
    vec4 mv = modelViewMatrix * vec4( position, 1.0 );
    vec3 toCam = cameraPosition - position;
    vec2 v = toCam.xz / max( length( toCam.xz ), 1e-3 );
    float vis = smoothstep( aFace.z - 0.05, aFace.z + 0.03, dot( v, aFace.xy ) );
    float fog = smoothstep( uFogNear, uFogFar, length( toCam ) );
    vA = vis * uLevel * ( 1.0 - 0.85 * fog );
    vCol = aColor;
    gl_PointSize = vA > 0.002 ? clamp( uPx * 1.2 / max( -mv.z, 1.0 ), 2.5, 18.0 ) : 0.0;
    gl_Position = projectionMatrix * mv;
  }
`;
const NAV_FRAG = /* glsl */ `
  varying vec3 vCol;
  varying float vA;
  void main() {
    float r = length( gl_PointCoord - 0.5 ) * 2.0;
    float a = 1.0 - smoothstep( 0.2, 1.0, r );
    gl_FragColor = vec4( mix( vCol, vec3( 1.0 ), 0.35 * ( 1.0 - smoothstep( 0.0, 0.35, r ) ) ), a * vA );
  }
`;
function makeNavLights(scene) {
  const pos = new Float32Array(NAV_MAX * 3);
  const col = new Float32Array(NAV_MAX * 3);
  const face = new Float32Array(NAV_MAX * 3);
  const geo = new THREE.BufferGeometry();
  const aPos = new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage);
  const aCol = new THREE.BufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
  const aFace = new THREE.BufferAttribute(face, 3).setUsage(THREE.DynamicDrawUsage);
  geo.setAttribute('position', aPos);
  geo.setAttribute('aColor', aCol);
  geo.setAttribute('aFace', aFace);
  geo.setDrawRange(0, 0);
  const uniforms = { uLevel: { value: 0 }, uPx: { value: 900 }, uFogNear: { value: 2500 }, uFogFar: { value: 30000 } };
  const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: NAV_VERT, fragmentShader: NAV_FRAG, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  points.visible = false;
  scene.add(points);
  return {
    level: 0,
    pixelHeight: 1000,
    update(boats, camera) {
      points.visible = this.level > 0.01;
      if (!points.visible) return;
      uniforms.uLevel.value = this.level;
      uniforms.uPx.value = this.pixelHeight / (2 * Math.tan((camera.fov * Math.PI) / 360));
      if (scene.fog) {
        uniforms.uFogNear.value = scene.fog.near;
        uniforms.uFogFar.value = scene.fog.far;
      }
      let n = 0;
      for (const b of boats.values()) {
        if (!b.alive || !b.navSpots) continue;
        const sh = Math.sin(b.h),
          ch = Math.cos(b.h);
        const y0 = b.mesh.position.y;
        for (const sp of b.navSpots) {
          if (n >= NAV_MAX) break;
          const k = n * 3;
          // boat space -> world: yaw by the heading (forward -z -> (sin h, -cos h))
          pos[k] = b.x + sp[0] * ch - sp[2] * sh;
          pos[k + 1] = y0 + sp[1];
          pos[k + 2] = b.z + sp[0] * sh + sp[2] * ch;
          const c = NAV_COLORS[sp[3]];
          col[k] = c[0];
          col[k + 1] = c[1];
          col[k + 2] = c[2];
          const brg = b.h + sp[4];
          face[k] = Math.sin(brg);
          face[k + 1] = -Math.cos(brg);
          face[k + 2] = Math.cos(sp[5]);
          n++;
        }
      }
      geo.setDrawRange(0, n);
      aPos.needsUpdate = aCol.needsUpdate = aFace.needsUpdate = true;
    },
  };
}

function phaseOf(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 33 + id.charCodeAt(i)) >>> 0;
  return (h % 1000) / 80;
}

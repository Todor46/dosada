// Rain: one LineSegments draw call, every drop animated in the vertex shader.
// Drops live in a world-anchored wrapped box that follows the camera (a little ahead of it, where the
// lens looks), so they don't swim when the camera moves. Density is the draw range; the buffers are
// allocated once for the heaviest rain. Separate from the fx.js pools so it never evicts smoke.
// Individual drops are per-client random; only intensity and slant come from the shared weather.
import * as THREE from 'three';

const N = 14000; // drops at full intensity
const BOX = new THREE.Vector3(60, 35, 60);
// Fall/drift accumulators wrap at BOX * WRAP. Each drop's speed factor is n / WRAP for an integer n,
// so (accumulator wrap) * factor is a whole number of boxes and no drop jumps when it wraps.
const WRAP = 40;
const AHEAD = 15; // box centre this far in front of the camera

const vert = /* glsl */ `
  attribute vec2 aEx; // x: speed factor, y: 0 head / 1 tail
  uniform vec3 uCenter;
  uniform vec3 uBox;
  uniform vec3 uVel;
  uniform vec3 uAcc;
  uniform vec3 uCam;
  uniform float uStreak;
  uniform float uFogNear;
  uniform float uFogFar;
  varying float vA;
  varying float vFog;
  void main() {
    float j = aEx.x;
    vec3 lo = uCenter - 0.5 * uBox;
    vec3 q = mod(position * uBox + uAcc * j - lo, uBox);
    vec3 e = q / uBox;
    vec3 edge = smoothstep(0.0, 0.12, e) * smoothstep(1.0, 0.88, e);
    vec3 w = lo + q - uVel * (j * uStreak * aEx.y);
    float d = distance(w, uCam);
    vA = edge.x * edge.y * edge.z * smoothstep(0.6, 2.5, d) * (1.0 - smoothstep(22.0, 44.0, d)) * mix(1.0, 0.15, aEx.y);
    vFog = smoothstep(uFogNear, uFogFar, d);
    gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
  }
`;
const frag = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uFogColor;
  uniform float uAlpha;
  varying float vA;
  varying float vFog;
  void main() {
    gl_FragColor = vec4(mix(uColor, uFogColor, vFog), uAlpha * vA);
  }
`;

export function createRain(scene) {
  const pos = new Float32Array(N * 6);
  const ex = new Float32Array(N * 4);
  for (let i = 0; i < N; i++) {
    const x = Math.random(),
      y = Math.random(),
      z = Math.random();
    const j = (32 + Math.floor(Math.random() * 17)) / WRAP; // 0.8 .. 1.2
    for (let v = 0; v < 2; v++) {
      pos.set([x, y, z], i * 6 + v * 3);
      ex[i * 4 + v * 2] = j;
      ex[i * 4 + v * 2 + 1] = v;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aEx', new THREE.BufferAttribute(ex, 2));
  geo.setDrawRange(0, 0);
  const uniforms = {
    uCenter: { value: new THREE.Vector3() },
    uBox: { value: BOX.clone() },
    uVel: { value: new THREE.Vector3() },
    uAcc: { value: new THREE.Vector3() },
    uCam: { value: new THREE.Vector3() },
    uStreak: { value: 0.05 },
    uFogNear: { value: 2500 },
    uFogFar: { value: 30000 },
    uColor: { value: new THREE.Color(0.62, 0.66, 0.72) },
    uFogColor: { value: new THREE.Color() },
    uAlpha: { value: 0.5 },
  };
  const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: vert, fragmentShader: frag, transparent: true, depthWrite: false, fog: false });
  const mesh = new THREE.LineSegments(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  mesh.visible = false;
  scene.add(mesh);

  const acc = uniforms.uAcc.value;
  const fwd = new THREE.Vector3();
  let drawn = 0;
  const wrap = (v, m) => ((v % m) + m) % m;

  return {
    mesh,
    get count() {
      return drawn;
    },
    /**
     * intensity 0..1 (draw share and fall speed); windU/windV m/s (east/south) slant the drops;
     * light 0..1 darkens the streaks under storm cloud; flash adds lightning; ambient 0..1 is the
     * scene's ambient light relative to day (night dims the streaks so they don't glow).
     */
    update(dt, camera, intensity, windU = 0, windV = 0, tSeconds = 0, light = 1, flash = 0, ambient = 1) {
      drawn = Math.round(N * Math.min(1, Math.max(0, intensity)));
      mesh.visible = drawn > 0;
      if (!drawn) return;
      geo.setDrawRange(0, drawn * 2);
      const fall = 9 + 5 * intensity;
      // slant grows faster than wind speed: a gale lays the rain nearly flat, a breeze barely tilts it
      const ws = Math.hypot(windU, windV);
      const k = Math.min(1.5, 0.3 + ws * 0.06);
      const hu = windU * k,
        hv = windV * k;
      uniforms.uVel.value.set(hu, -fall, hv);
      acc.x = wrap(acc.x + hu * dt, BOX.x * WRAP);
      acc.y = wrap(acc.y - fall * dt, BOX.y * WRAP);
      acc.z = wrap(acc.z + hv * dt, BOX.z * WRAP);
      camera.getWorldDirection(fwd);
      fwd.y = 0;
      if (fwd.lengthSq() > 1e-6) fwd.normalize();
      uniforms.uCam.value.copy(camera.position);
      uniforms.uCenter.value.copy(camera.position).addScaledVector(fwd, AHEAD);
      uniforms.uCenter.value.y = camera.position.y + 6;
      const f = scene.fog;
      if (f) {
        uniforms.uFogNear.value = f.near;
        uniforms.uFogFar.value = f.far;
        f.color.getRGB(uniforms.uFogColor.value, THREE.SRGBColorSpace); // display space, like three's fog
      }
      const l = (0.35 + 0.65 * light) * ambient + flash * 1.5;
      uniforms.uColor.value.setRGB(0.62 * l, 0.66 * l, 0.72 * l);
      uniforms.uAlpha.value = (0.28 + 0.32 * intensity) * (0.5 + 0.5 * ambient);
    },
  };
}

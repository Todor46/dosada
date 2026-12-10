// Builds Boka Bay from the real OSM coastline and, when the server has it, the real Copernicus heights.
// The water mask and heights live in sim/watermask.js so the server ticks the same shore and hills.
// Terrain meshes, houses, and the minimap stay in the browser.
import * as THREE from 'three';
import { clamp } from './geo.js';
import { fbm } from './noise.js';
import { CELL, buildWaterMask } from './sim/watermask.js';

export { CELL };
const MARGIN = 3500; // terrain drawn beyond the playable box
const MESH_STEP = 60;

// dem: parseDem() result, or null for synthetic hills
export function buildWorld(ways, dem = null) {
  const api = buildWaterMask(ways, dem);
  if (api.source === 'fallback') console.warn('coastline mask looks wrong or missing, using fallback');
  if (api.demSource !== 'copernicus') console.warn('no terrain heights from the server, using synthetic hills');
  api.terrain = buildTerrainMesh(api);
  api.houses = buildHouses(api, api.landDist, api.water);
  // 0 by day .. 1 at night: lit windows in the villages
  api.setNight = (v) => (api.houses.userData.night.value = v);
  api.mapCanvas = buildMapCanvas(api, api.landDist);
  return api;
}

function buildTerrainMesh(world) {
  const x0 = world.xmin - MARGIN,
    z0 = world.zmin - MARGIN;
  const TW = world.W + 2 * MARGIN,
    TH = world.H + 2 * MARGIN;
  const sx = Math.round(TW / MESH_STEP),
    sz = Math.round(TH / MESH_STEP);
  const vx = sx + 1,
    vz = sz + 1;
  const pos = new Float32Array(vx * vz * 3);
  const col = new Float32Array(vx * vz * 3);
  const hs = new Float32Array(vx * vz);
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) {
      const x = x0 + (i / sx) * TW,
        z = z0 + (j / sz) * TH;
      const h = world.heightAt(x, z);
      const k = j * vx + i;
      hs[k] = h;
      pos[k * 3] = x;
      pos[k * 3 + 1] = h;
      pos[k * 3 + 2] = z;
    }
  const c = new THREE.Color();
  const sand = new THREE.Color(0.66, 0.6, 0.5),
    green = new THREE.Color(0.17, 0.27, 0.11),
    olive = new THREE.Color(0.33, 0.37, 0.2),
    rock = new THREE.Color(0.55, 0.53, 0.49),
    lime = new THREE.Color(0.7, 0.68, 0.62),
    deep = new THREE.Color(0.2, 0.3, 0.28);
  for (let j = 0; j < vz; j++)
    for (let i = 0; i < vx; i++) {
      const k = j * vx + i;
      const h = hs[k];
      const hx = hs[j * vx + Math.min(vx - 1, i + 1)] - hs[j * vx + Math.max(0, i - 1)];
      const hz = hs[Math.min(vz - 1, j + 1) * vx + i] - hs[Math.max(0, j - 1) * vx + i];
      const slope = Math.hypot(hx, hz) / (2 * MESH_STEP);
      const x = pos[k * 3],
        z = pos[k * 3 + 2];
      const nse = fbm(x * 0.003, z * 0.003, 2);
      if (h < 0) c.copy(deep);
      else if (h < 7) c.copy(sand);
      else {
        // dark maquis low down, drier scrub higher, grey cliffs where it's steep, and the bare pale
        // karst of Lovćen and Orjen on top (real heights run to ~1900 m, so the thresholds sit high)
        c.copy(green).lerp(olive, nse);
        c.lerp(olive, clamp((h - 300) / 700, 0, 0.5));
        c.lerp(rock, clamp((slope - 0.6) * 1.4, 0, 0.9));
        c.lerp(lime, clamp((h - 900) / 700, 0, 0.85) * (0.65 + 0.35 * nse));
      }
      col[k * 3] = c.r;
      col[k * 3 + 1] = c.g;
      col[k * 3 + 2] = c.b;
    }
  const idx = new Uint32Array(sx * sz * 6);
  let p = 0;
  for (let j = 0; j < sz; j++)
    for (let i = 0; i < sx; i++) {
      const a = j * vx + i,
        b = (j + 1) * vx + i,
        c2 = j * vx + i + 1,
        d = (j + 1) * vx + i + 1;
      idx[p++] = a;
      idx[p++] = b;
      idx[p++] = c2;
      idx[p++] = b;
      idx[p++] = d;
      idx[p++] = c2;
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  return new THREE.Mesh(g, m);
}

// Stone houses with terracotta roofs along the shore
function buildHouses(world, landDist, water) {
  const MAX = 3200;
  const box = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
  const roofG = new THREE.ConeGeometry(0.75, 0.45, 4).rotateY(Math.PI / 4).translate(0, 0.225, 0);
  const night = { value: 0 };
  const walls = new THREE.InstancedMesh(box, windowMaterial(night), MAX);
  const roofs = new THREE.InstancedMesh(roofG, new THREE.MeshStandardMaterial({ color: 0xb4532e, roughness: 0.8 }), MAX);
  const m = new THREE.Matrix4(),
    q = new THREE.Quaternion(),
    s = new THREE.Vector3(),
    v = new THREE.Vector3(),
    up = new THREE.Vector3(0, 1, 0);
  const wallCols = [0xe8dfcf, 0xd9ccb3, 0xf2efe6, 0xcfc2a8, 0xe6d3b0].map((h) => new THREE.Color(h));
  let count = 0;
  for (let t = 0; t < 120000 && count < MAX; t++) {
    const x = world.xmin + Math.random() * world.W,
      z = world.zmin + Math.random() * world.H;
    const i = Math.floor((x - world.xmin) / CELL),
      j = Math.floor((z - world.zmin) / CELL);
    const k = j * world.cols + i;
    if (water[k]) continue;
    const d = landDist[k] * CELL;
    if (d < 12 || d > 450) continue;
    if (fbm(x * 0.0018 + 11, z * 0.0018, 3) < 0.53) continue;
    const h = world.heightAt(x, z);
    if (h > 170) continue;
    const slope = Math.abs(world.heightAt(x + 8, z) - world.heightAt(x - 8, z)) + Math.abs(world.heightAt(x, z + 8) - world.heightAt(x, z - 8));
    if (slope > 14) continue;
    const w = 7 + Math.random() * 6,
      dd = 7 + Math.random() * 6,
      hh = 5 + Math.random() * 6;
    q.setFromAxisAngle(up, Math.random() * Math.PI);
    v.set(x, h - 2, z);
    s.set(w, hh + 2, dd);
    m.compose(v, q, s);
    walls.setMatrixAt(count, m);
    walls.setColorAt(count, wallCols[(Math.random() * wallCols.length) | 0]);
    v.set(x, h + hh, z);
    s.set(w * 1.35, w * 0.9, dd * 1.35);
    m.compose(v, q, s);
    roofs.setMatrixAt(count, m);
    count++;
  }
  walls.count = roofs.count = count;
  const g = new THREE.Group();
  g.add(walls, roofs);
  g.userData.night = night;
  return g;
}

// Wall material with warm windows that light up at night: an emissive grid on the side faces, in
// metres (the instance scale), with a per-window hash picking which rooms are lit. Far away, where a
// window is smaller than a pixel, it fades to the average glow instead of shimmering.
function windowMaterial(night) {
  const m = new THREE.MeshStandardMaterial({ roughness: 0.9 });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uWinNight = night;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWinP;\nvarying vec3 vWinN;\nvarying vec3 vWinS;\nvarying float vWinId;')
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vWinP = position;
        vWinN = normal;
        vWinS = vec3( 1.0 );
        vWinId = 0.0;
        #ifdef USE_INSTANCING
          vWinS = vec3( length( instanceMatrix[ 0 ].xyz ), length( instanceMatrix[ 1 ].xyz ), length( instanceMatrix[ 2 ].xyz ) );
          vWinId = float( gl_InstanceID );
        #endif`
      );
    sh.fragmentShader = sh.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uWinNight;
        varying vec3 vWinP;
        varying vec3 vWinN;
        varying vec3 vWinS;
        varying float vWinId;
        float winHash( vec3 p ) {
          p = fract( p * 0.1031 );
          p += dot( p, p.zyx + 31.32 );
          return fract( ( p.x + p.y ) * p.z );
        }`
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if ( uWinNight > 0.0 && abs( vWinN.y ) < 0.5 ) {
          vec3 pm = vWinP * vWinS;
          bool xFace = abs( vWinN.x ) > 0.5;
          // the bottom 2 m are buried in the slope; windows from 1 m above ground to under the eaves
          vec2 cell = vec2( ( xFace ? pm.z : pm.x ) / 2.6, ( pm.y - 3.0 ) / 2.8 );
          vec2 f = fract( cell );
          float win = step( 0.3, f.x ) * step( f.x, 0.7 ) * step( 0.25, f.y ) * step( f.y, 0.7 );
          win *= step( 0.0, cell.y ) * step( pm.y, vWinS.y - 0.6 );
          float face = xFace ? sign( vWinN.x ) : 2.0 * sign( vWinN.z );
          float lit = step( 0.6, winHash( vec3( floor( cell ), vWinId * 7.0 + face ) ) );
          float px = max( fwidth( cell.x ), fwidth( cell.y ) );
          float glow = mix( win * lit, 0.07, smoothstep( 0.25, 0.7, px ) );
          totalEmissiveRadiance += vec3( 1.0, 0.6, 0.28 ) * 2.2 * glow * uWinNight;
        }`
      );
  };
  return m;
}

function buildMapCanvas(world, landDist) {
  const { cols, rows, water } = world;
  const c = document.createElement('canvas');
  c.width = cols;
  c.height = rows;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(cols, rows);
  for (let i = 0; i < cols * rows; i++) {
    const o = i * 4;
    if (water[i]) {
      img.data[o] = 22;
      img.data[o + 1] = 92;
      img.data[o + 2] = 118;
    } else {
      const t = Math.min(1, (landDist[i] * CELL) / 2500);
      img.data[o] = 70 + t * 60;
      img.data[o + 1] = 86 + t * 40;
      img.data[o + 2] = 52 + t * 50;
    }
    img.data[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

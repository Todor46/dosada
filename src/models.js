// Procedural low-poly models: boats, the jet-surfer, name labels
import * as THREE from 'three';

const std = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.6, metalness: 0.05, ...o });
export const MAT = {
  white: std(0xf4f3ee),
  offwhite: std(0xdad6cc),
  navy: std(0x1b2f63),
  blue: std(0x2557b8),
  red: std(0xb3261e),
  dark: std(0x24262b),
  wood: std(0x8a5a32),
  glass: std(0x1d2c3c, { roughness: 0.15, metalness: 0.6 }),
  yellow: std(0xf2c230),
  grey: std(0x7a7e84),
  orange: std(0xe0701f),
  green: std(0x2f6b3a),
  teak: std(0xb8875a),
  char: std(0x1a1714, { roughness: 1 }),
};
const CAR_COLORS = [0xc0392b, 0x2c3e50, 0xecf0f1, 0x7f8c8d, 0x2980b9, 0x16a085, 0xf1c40f, 0x111111].map((c) => std(c, { roughness: 0.35, metalness: 0.4 }));

function box(g, w, h, d, x, y, z, mat) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y + h / 2, z);
  g.add(m);
  return m;
}

// Top-view hull outline, bow at -z, deck at y=hgt, keel at y=0
function hull(L, B, hgt, bowFrac = 0.32, doubleEnded = false) {
  const s = new THREE.Shape();
  const bow = L * (0.5 - bowFrac);
  if (doubleEnded) {
    s.moveTo(0, -L / 2);
    s.quadraticCurveTo(B / 2, -L * 0.45, B / 2, -bow);
  } else {
    s.moveTo(-B / 2, -L / 2);
    s.lineTo(B / 2, -L / 2);
  }
  s.lineTo(B / 2, bow);
  s.quadraticCurveTo(B / 2, L * 0.46, 0, L / 2);
  s.quadraticCurveTo(-B / 2, L * 0.46, -B / 2, bow);
  if (doubleEnded) {
    s.lineTo(-B / 2, -bow);
    s.quadraticCurveTo(-B / 2, -L * 0.45, 0, -L / 2);
  } else s.lineTo(-B / 2, -L / 2);
  const g = new THREE.ExtrudeGeometry(s, { depth: hgt, bevelEnabled: false, curveSegments: 5 });
  g.rotateX(-Math.PI / 2);
  return g;
}

/** returns { group, top, lights } ; local forward = -z, waterline y=0 */
export function makeBoatMesh(kind, L, B) {
  const g = new THREE.Group();
  const inner = new THREE.Group();
  g.add(inner);
  let lights = null;
  let top = 3;
  const H = (h, draft, mat, bowFrac, dbl) => {
    const m = new THREE.Mesh(hull(L, B, h, bowFrac, dbl), mat);
    m.position.y = -draft;
    inner.add(m);
    return h - draft;
  };
  switch (kind) {
    case 'ferry': {
      const deck = H(3.2, 1.4, MAT.white, 0.12, true);
      // blue stripe
      const stripe = new THREE.Mesh(hull(L * 1.005, B * 1.01, 0.7, 0.12, true), MAT.blue);
      stripe.position.y = -0.2;
      inner.add(stripe);
      box(inner, B * 0.98, 0.2, L * 0.86, 0, deck, 0, MAT.grey);
      box(inner, B * 0.2, 4.2, L * 0.6, B * 0.38, deck, 0, MAT.white);
      box(inner, B * 0.2, 1.2, L * 0.6, B * 0.38, deck + 2.2, 0, MAT.glass).scale.x = 1.02;
      box(inner, B * 0.3, 2.6, 6, B * 0.33, deck + 4.2, 0, MAT.white);
      box(inner, B * 0.31, 0.9, 6.1, B * 0.33, deck + 5.3, 0, MAT.glass);
      // cars
      const lanes = [-B * 0.3, -B * 0.08, B * 0.14];
      for (const lx of lanes)
        for (let z = -L * 0.38; z < L * 0.36; z += 5.5) {
          if (Math.random() < 0.25) continue;
          const car = box(inner, 1.8, 1.4, 4.2, lx, deck + 0.2, z, CAR_COLORS[(Math.random() * CAR_COLORS.length) | 0]);
          car.rotation.y = (Math.random() - 0.5) * 0.06;
        }
      top = deck + 7;
      break;
    }
    case 'cruise': {
      const deck = H(14, 7, MAT.navy, 0.3);
      const levels = 6;
      for (let i = 0; i < levels; i++) {
        const w = B * (0.96 - i * 0.05),
          l = L * (0.78 - i * 0.07);
        box(inner, w, 2.8, l, 0, deck + i * 3, L * 0.06 + i * 1.5, i % 2 ? MAT.white : MAT.offwhite);
        box(inner, w * 1.01, 0.9, l * 0.98, 0, deck + i * 3 + 1.2, L * 0.06 + i * 1.5, MAT.glass);
      }
      const f = box(inner, B * 0.22, 12, L * 0.07, 0, deck + levels * 3, L * 0.22, MAT.white);
      box(inner, B * 0.23, 3, L * 0.071, 0, deck + levels * 3 + 9, L * 0.22, MAT.blue);
      f.rotation.x = 0.05;
      top = deck + levels * 3 + 12;
      break;
    }
    case 'cargo': {
      const deck = H(9, 5, MAT.red, 0.25);
      const cc = [MAT.blue, MAT.orange, MAT.green, MAT.red, MAT.grey, MAT.yellow];
      for (let z = -L * 0.32; z < L * 0.28; z += 6.4)
        for (let x = -B * 0.38; x <= B * 0.38; x += 2.6) {
          const stacks = 1 + ((Math.random() * 3) | 0);
          for (let s = 0; s < stacks; s++) box(inner, 2.4, 2.5, 6, x, deck + s * 2.6, z, cc[(Math.random() * cc.length) | 0]);
        }
      box(inner, B * 0.9, 10, 8, 0, deck, L * 0.4, MAT.white);
      box(inner, B * 0.92, 1.2, 8.1, 0, deck + 8, L * 0.4, MAT.glass);
      top = deck + 11;
      break;
    }
    case 'sail': {
      const deck = H(1.4, 0.6, MAT.white, 0.4);
      box(inner, B * 0.5, 0.7, L * 0.3, 0, deck, L * 0.05, MAT.teak);
      const mastH = L * 1.35;
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, mastH, 6), MAT.grey);
      mast.position.set(0, deck + mastH / 2, -L * 0.08);
      inner.add(mast);
      const sh = new THREE.Shape();
      sh.moveTo(0, 0.8);
      sh.lineTo(0, mastH * 0.95);
      sh.lineTo(L * 0.42, 0.8);
      const sail = new THREE.Mesh(new THREE.ShapeGeometry(sh), new THREE.MeshStandardMaterial({ color: 0xfbfaf5, side: THREE.DoubleSide, roughness: 0.9 }));
      sail.rotation.y = Math.PI / 2 + 0.35;
      sail.position.set(0, deck, -L * 0.08);
      inner.add(sail);
      const jib = new THREE.Shape();
      jib.moveTo(0, 0.6);
      jib.lineTo(0, mastH * 0.8);
      jib.lineTo(-L * 0.36, 0.6);
      const j = new THREE.Mesh(new THREE.ShapeGeometry(jib), sail.material);
      j.rotation.y = Math.PI / 2 + 0.25;
      j.position.set(0, deck, -L * 0.1);
      inner.add(j);
      top = deck + mastH;
      break;
    }
    case 'speed':
    case 'police': {
      const isP = kind === 'police';
      const deck = H(1.1, 0.4, isP ? MAT.white : Math.random() < 0.5 ? MAT.white : MAT.red, 0.45);
      const stripe = new THREE.Mesh(hull(L * 1.01, B * 1.02, 0.25, 0.45), isP ? MAT.blue : MAT.dark);
      stripe.position.y = 0.2;
      inner.add(stripe);
      box(inner, B * 0.85, 0.5, L * 0.3, 0, deck, L * 0.12, MAT.teak);
      const ws = box(inner, B * 0.8, 0.7, 0.1, 0, deck, -L * 0.05, MAT.glass);
      ws.rotation.x = -0.5;
      box(inner, 0.5, 0.6, 0.5, 0, deck, L * 0.43, MAT.dark); // outboard
      top = deck + 1.5;
      if (isP) {
        box(inner, B * 0.6, 1.3, L * 0.22, 0, deck, -L * 0.02, MAT.white);
        box(inner, 0.25, 1.4, 0.25, 0, deck + 1.3, 0, MAT.grey);
        const red = box(inner, 0.5, 0.25, 0.3, -0.35, deck + 2.7, 0, new THREE.MeshBasicMaterial({ color: 0xff2020 }));
        const blu = box(inner, 0.5, 0.25, 0.3, 0.35, deck + 2.7, 0, new THREE.MeshBasicMaterial({ color: 0x2050ff }));
        lights = [red, blu];
        top = deck + 3;
      }
      break;
    }
    case 'fishing': {
      const deck = H(2, 0.9, Math.random() < 0.5 ? MAT.blue : MAT.wood, 0.35);
      box(inner, B * 0.98, 0.3, L * 0.98, 0, deck - 0.2, 0, MAT.white).scale.z = 0.9;
      box(inner, B * 0.55, 2, L * 0.22, 0, deck, -L * 0.1, MAT.white);
      box(inner, B * 0.56, 0.6, L * 0.221, 0, deck + 1.2, -L * 0.1, MAT.glass);
      const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, L * 0.5, 6), MAT.grey);
      mast.position.set(0, deck + L * 0.25, L * 0.15);
      inner.add(mast);
      top = deck + L * 0.5;
      break;
    }
    case 'tug': {
      const deck = H(3, 1.5, MAT.dark, 0.3);
      box(inner, B * 1.02, 1.3, L * 1.0, 0, deck - 1.4, 0, MAT.red).scale.z = 0.92;
      box(inner, B * 0.6, 3.2, L * 0.35, 0, deck, -L * 0.08, MAT.orange);
      box(inner, B * 0.45, 2, L * 0.18, 0, deck + 3.2, -L * 0.1, MAT.white);
      box(inner, B * 0.46, 0.7, L * 0.181, 0, deck + 4.2, -L * 0.1, MAT.glass);
      top = deck + 6;
      break;
    }
    case 'passenger': {
      const deck = H(2.2, 1, MAT.white, 0.3);
      box(inner, B * 0.85, 2.2, L * 0.6, 0, deck, L * 0.05, MAT.white);
      box(inner, B * 0.87, 0.9, L * 0.58, 0, deck + 1.1, L * 0.05, MAT.glass);
      box(inner, B * 0.95, 0.15, L * 0.72, 0, deck + 2.2, L * 0.05, MAT.blue);
      top = deck + 2.6;
      break;
    }
    default: {
      // yacht
      const deck = H(2.6, 1.1, MAT.white, 0.38);
      box(inner, B * 0.95, 0.2, L * 0.9, 0, deck - 0.1, 0.02 * L, MAT.teak).scale.x = 0.96;
      box(inner, B * 0.78, 1.8, L * 0.5, 0, deck, L * 0.08, MAT.white);
      box(inner, B * 0.8, 0.8, L * 0.48, 0, deck + 0.7, L * 0.08, MAT.glass);
      box(inner, B * 0.6, 1.5, L * 0.3, 0, deck + 1.8, L * 0.12, MAT.white);
      box(inner, B * 0.62, 0.6, L * 0.28, 0, deck + 2.3, L * 0.12, MAT.glass);
      top = deck + 3.4;
    }
  }
  g.rotation.order = 'YXZ';
  g.traverse((o) => {
    if (o.isMesh) o.userData.origMat = o.material;
  });
  return { group: g, top, lights };
}

// Navigation lights in boat space (forward = -z): red port (-x) and green starboard (+x) sidelights,
// a white masthead light and a white stern light. Each spot is [x, y, z, colour, bearing, halfArc]:
// colour 0 red, 1 green, 2 white; the light shows within halfArc of `bearing` (radians clockwise
// from the bow), the arcs from the collision regulations. Drawn as points by boats.js (one draw call).
export const NAV_COLORS = [
  [1.0, 0.16, 0.12],
  [0.15, 1.0, 0.35],
  [1.0, 0.95, 0.85],
];
export function navLightSpots(kind, L, B, top) {
  if (kind === 'police') return []; // has its own blue/red flashers
  const side = Math.max(0.8, Math.min(top * 0.45, 12));
  const side56 = (56.25 * Math.PI) / 180;
  return [
    [-B / 2 - 0.15, side, -L * 0.12, 0, -side56, side56],
    [B / 2 + 0.15, side, -L * 0.12, 1, side56, side56],
    [0, top + 0.4, -L * 0.08, 2, 0, (112.5 * Math.PI) / 180],
    [0, Math.max(0.8, top * 0.3), L * 0.49, 2, Math.PI, (67.5 * Math.PI) / 180],
  ];
}

export function charBoat(group) {
  group.traverse((o) => {
    if (o.isMesh && Math.random() < 0.85) o.material = MAT.char;
  });
}

// --------------------------------------------------------------------- player
export function makeSurfer() {
  const g = new THREE.Group();
  const rig = new THREE.Group();
  g.add(rig);
  const board = new THREE.Mesh(new THREE.CapsuleGeometry(0.4, 1.7, 4, 14).rotateX(Math.PI / 2).scale(1, 0.22, 1), std(0xff6a1a, { roughness: 0.35 }));
  board.position.y = 0.08;
  rig.add(board);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.2, 2.2), MAT.white);
  stripe.position.y = 0.09;
  rig.add(stripe);
  box(rig, 0.35, 0.18, 0.35, 0, 0.05, 1.15, MAT.dark); // jet
  const suit = std(0x1c1f26, { roughness: 0.7 });
  const skin = std(0xe0ac83, { roughness: 0.8 });
  const legG = new THREE.CylinderGeometry(0.09, 0.08, 0.85, 8);
  for (const z of [-0.28, 0.28]) {
    const l = new THREE.Mesh(legG, suit);
    l.position.set(0, 0.62, z);
    l.rotation.x = z > 0 ? 0.25 : -0.25;
    rig.add(l);
  }
  const torso = box(rig, 0.3, 0.62, 0.42, 0, 1.0, 0, std(0x2a9d8f));
  torso.rotation.y = 0.5;
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.15, 14, 10), skin);
  head.position.set(0, 1.82, -0.02);
  rig.add(head);
  const shades = box(rig, 0.24, 0.06, 0.06, 0, 1.82, -0.16, MAT.dark);
  shades.position.y = 1.83;
  const cap = new THREE.Mesh(new THREE.SphereGeometry(0.155, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2), std(0xd62828));
  cap.position.set(0, 1.84, -0.02);
  rig.add(cap);
  // bazooka on the right shoulder pointing forward
  const baz = new THREE.Group();
  const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 1.5, 10).rotateX(Math.PI / 2), std(0x4b5320, { roughness: 0.7 }));
  baz.add(tube);
  const bell = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.1, 0.25, 10).rotateX(Math.PI / 2), MAT.dark);
  bell.position.z = 0.8;
  baz.add(bell);
  box(baz, 0.06, 0.12, 0.12, 0, 0.08, -0.2, MAT.dark);
  baz.position.set(0.24, 1.58, -0.1);
  rig.add(baz);
  const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.6, 6).rotateX(Math.PI / 2.4), suit);
  arm.position.set(0.18, 1.3, -0.25);
  rig.add(arm);
  g.rotation.order = 'YXZ';
  return { group: g, rig, baz };
}

// Low-poly F-16, nose at -Z, about 15 m long so the chase camera reads it the way the board does.
// `baz` sits on the nose and yaws with the same aim the rockets use. `flame` is the nozzle plume.
export function makeJet() {
  const g = new THREE.Group();
  const rig = new THREE.Group();
  g.add(rig);
  const body = std(0xc5ccd1, { metalness: 0.55, roughness: 0.32 });
  const belly = std(0x8b9298, { metalness: 0.4, roughness: 0.45 });
  const dark = std(0x2c3136, { metalness: 0.6, roughness: 0.4 });
  const fuse = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.95, 9.4, 12).rotateX(Math.PI / 2), body);
  fuse.position.set(0, 0.95, 0.6);
  fuse.userData.paint = 'body';
  rig.add(fuse);
  const nose = new THREE.Mesh(new THREE.ConeGeometry(0.55, 3.6, 12).rotateX(-Math.PI / 2), dark);
  nose.position.set(0, 0.95, -5.2);
  rig.add(nose);
  const under = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.28, 6.2), belly);
  under.position.set(0, 0.42, 0.8);
  under.userData.paint = 'belly';
  rig.add(under);
  // Cropped delta wings, swept back so the planform reads as a fighter from behind.
  for (const side of [-1, 1]) {
    const wing = new THREE.Mesh(new THREE.BoxGeometry(4.7, 0.1, 2.5), body);
    wing.position.set(side * 2.85, 0.72, 1.15);
    wing.rotation.y = side * 0.42;
    wing.userData.paint = 'body';
    rig.add(wing);
    const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 1.3, 6).rotateX(Math.PI / 2), dark);
    rail.position.set(side * 2.2, 0.52, 0.4);
    rig.add(rail);
  }
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.5, 2.1), body);
  fin.position.set(0, 2.35, 3.7);
  fin.rotation.x = -0.25;
  fin.userData.paint = 'body';
  rig.add(fin);
  const stab = new THREE.Mesh(new THREE.BoxGeometry(3.6, 0.08, 1.15), body);
  stab.position.set(0, 0.85, 4.15);
  stab.userData.paint = 'body';
  rig.add(stab);
  const canopy = new THREE.Mesh(
    new THREE.SphereGeometry(0.52, 14, 10, 0, Math.PI * 2, 0, Math.PI / 2),
    std(0x163646, { metalness: 0.75, roughness: 0.08, transparent: true, opacity: 0.9 })
  );
  canopy.scale.set(0.8, 0.62, 1.55);
  canopy.position.set(0, 1.5, -1.35);
  rig.add(canopy);
  const intake = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.48, 2.4), dark);
  intake.position.set(0, 0.38, 0.15);
  rig.add(intake);
  const nozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.55, 0.9, 12).rotateX(Math.PI / 2), dark);
  nozzle.position.set(0, 0.95, 5.45);
  rig.add(nozzle);
  // Cone tip points +Y; rotateX(+90°) sends it backward, out of the nozzle.
  const flame = new THREE.Mesh(new THREE.ConeGeometry(0.3, 2.1, 8).rotateX(Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xff7a1a }));
  flame.position.set(0, 0.95, 6.7);
  rig.add(flame);
  const baz = new THREE.Group();
  const gun = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.9, 6).rotateX(Math.PI / 2), dark);
  baz.add(gun);
  baz.position.set(0, 0.72, -6.9);
  rig.add(baz);
  g.rotation.order = 'YXZ';
  return { group: g, rig, baz, flame };
}

// Red and blue share one airframe. Only the painted panels change; the canopy and metal stay.
export function paintJet(group, team) {
  const body = team === 'red' ? 0xe11d48 : team === 'blue' ? 0x3b82f6 : 0xc5ccd1;
  const belly = team === 'red' ? 0x9f1239 : team === 'blue' ? 0x1e3a8a : 0x8b9298;
  group.traverse((o) => {
    if (!o.isMesh || !o.userData.paint || !o.material?.color) return;
    o.material.color.setHex(o.userData.paint === 'belly' ? belly : body);
  });
}

export function makeRocket() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.7, 8).rotateX(Math.PI / 2), MAT.grey);
  g.add(body);
  const tip = new THREE.Mesh(new THREE.ConeGeometry(0.08, 0.25, 8).rotateX(-Math.PI / 2), MAT.red);
  tip.position.z = -0.47;
  g.add(tip);
  const glow = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), new THREE.MeshBasicMaterial({ color: 0xffc060 }));
  glow.position.z = 0.4;
  g.add(glow);
  return g;
}

const NET_MAT = new THREE.MeshBasicMaterial({ color: 0xe8dcb5, wireframe: true, transparent: true, opacity: 0.9 });
const FLOAT_MAT = std(0xf97316, { roughness: 0.4 });

// A thrown fishing net: an open mesh disc with orange floats on the rim. Spin it around y.
export function makeNet() {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.CircleGeometry(1.8, 12, 0, Math.PI * 2).rotateX(-Math.PI / 2), NET_MAT));
  const ball = new THREE.SphereGeometry(0.13, 6, 4);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const f = new THREE.Mesh(ball, FLOAT_MAT);
    f.position.set(Math.cos(a) * 1.8, 0, Math.sin(a) * 1.8);
    g.add(f);
  }
  return g;
}

// The net draped over a surfer who got caught.
export function makeNetWrap() {
  const g = new THREE.Group();
  g.add(new THREE.Mesh(new THREE.SphereGeometry(1.5, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.55), NET_MAT));
  const ball = new THREE.SphereGeometry(0.12, 6, 4);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const f = new THREE.Mesh(ball, FLOAT_MAT);
    f.position.set(Math.cos(a) * 1.45, 0.25, Math.sin(a) * 1.45);
    g.add(f);
  }
  g.position.y = 0.2;
  g.visible = false;
  return g;
}

// --------------------------------------------------------------------- labels
export function makeLabel(title, sub, accent = '#4ade80', hp = null) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const f1 = 'bold 30px system-ui, sans-serif',
    f2 = '22px system-ui, sans-serif';
  const segs = 5,
    segW = 11,
    segH = 16,
    segGap = 3;
  const barsW = hp ? segs * segW + (segs - 1) * segGap : 0;
  ctx.font = f1;
  const w1 = ctx.measureText(title).width;
  ctx.font = f2;
  const w2 = sub ? ctx.measureText(sub).width : 0;
  const subRow = w2 + (hp && sub ? 12 : 0) + barsW;
  const W = Math.ceil(Math.max(w1, subRow) + 32),
    Hh = sub || hp ? 78 : 48;
  c.width = W;
  c.height = Hh;
  ctx.fillStyle = 'rgba(8,14,22,0.62)';
  ctx.beginPath();
  ctx.roundRect(0, 0, W, Hh, 12);
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 6, Hh);
  ctx.font = f1;
  ctx.fillStyle = '#fff';
  ctx.fillText(title, 16, 34);
  if (sub) {
    ctx.font = f2;
    ctx.fillStyle = accent;
    ctx.fillText(sub, 16, 64);
  }
  if (hp) {
    let bx = 16 + (sub ? w2 + 12 : 0);
    const by = 48;
    for (let i = 0; i < segs; i++) {
      ctx.fillStyle = i < hp.filled ? hp.color : 'rgba(255,255,255,0.22)';
      ctx.beginPath();
      ctx.roundRect(bx, by, segW, segH, 3);
      ctx.fill();
      bx += segW + segGap;
    }
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mat = new THREE.SpriteMaterial({ map: tex, depthTest: false, depthWrite: false, transparent: true, sizeAttenuation: false });
  const s = new THREE.Sprite(mat);
  const sh = 0.055 * (Hh / 78);
  s.scale.set((sh * W) / Hh, sh, 1);
  s.center.set(0.5, 0);
  s.renderOrder = 999;
  s.userData.dispose = () => {
    tex.dispose();
    mat.dispose();
  };
  return s;
}

// Other surfers and server rockets. No local physics: they are posed from snapshots.
import * as THREE from 'three';
import { makeSurfer, makeJet, makeRocket, makeLabel, makeNet, makeNetWrap, paintJet } from './models.js';
import { clamp, rand } from './geo.js';

const ROLE_TAG = { smuggler: ['SMUGGLER · ', '#f43f5e'], police: ['POLICE · ', '#60a5fa'] };
const TEAM_TAG = { red: ['RED · ', '#fb7185'], blue: ['BLUE · ', '#60a5fa'] };

// Name plus a 5-segment health bar, floating above a board. Smuggler Run adds the player's role.
export function setSurferLabel(group, prev, name, hp, role = '', team = '') {
  const h = Math.max(0, Math.min(100, Math.round(Number(hp) || 0)));
  const title = name || 'Surfer';
  const key = title + '|' + h + '|' + role + '|' + team;
  if (prev && prev.key === key) return prev;
  if (prev?.sprite) {
    group.remove(prev.sprite);
    prev.sprite.userData.dispose();
  }
  const filled = h <= 0 ? 0 : Math.ceil(h / 20);
  const color = h < 30 ? '#ef4444' : h < 60 ? '#f97316' : '#4ade80';
  const [tag, accent] = ROLE_TAG[role] || TEAM_TAG[team] || ['', '#67e8f9'];
  const sprite = makeLabel(title, tag + 'HP ' + h, accent, { filled, color });
  sprite.position.set(0, 2.55, 0);
  group.add(sprite);
  return { key, sprite };
}

export class RemoteSurfers {
  constructor(scene) {
    this.scene = scene;
    this.map = new Map();
  }
  apply(players, dt, t, selfId) {
    const seen = new Set();
    for (const s of players) {
      if (!s || s.id === selfId) continue;
      seen.add(s.id);
      const craft = s.craft === 'plane' ? 'plane' : 'paddle';
      let v = this.map.get(s.id);
      if (!v || v.craft !== craft) {
        if (v) {
          this.scene.remove(v.group);
          if (v.tag?.sprite) v.tag.sprite.userData.dispose();
        }
        const made = craft === 'plane' ? makeJet() : makeSurfer();
        v = { ...made, craft, id: s.id, tag: null, alive: true, wrap: makeNetWrap(), team: '' };
        v.group.add(v.wrap);
        this.scene.add(v.group);
        this.map.set(s.id, v);
      }
      const team = s.team === 'red' || s.team === 'blue' ? s.team : '';
      if (craft === 'plane' && v.team !== team) {
        v.team = team;
        paintJet(v.group, team);
      }
      v.tag = setSurferLabel(v.group, v.tag, s.name || s.id, s.hp, s.role || '', team);
      if (v.tag?.sprite) v.tag.sprite.position.y = craft === 'plane' ? 5.6 : 2.55;
      v.role = s.role || '';
      v.team = team;
      const alive = s.alive !== false;
      const bob = Math.sin(t * 2.1 + s.id.charCodeAt(0)) * 0.08;
      const speed = s.speed || 0;
      if (craft === 'plane') {
        const alt = s.alt || 0;
        v.group.position.set(s.x, alive ? alt : Math.max(0, v.group.position.y - dt * 6), s.z);
        v.group.quaternion.set(s.qx || 0, s.qy || 0, s.qz || 0, s.qw == null ? 1 : s.qw);
        if (v.flame) {
          v.flame.visible = alive && speed > 8;
          if (v.flame.visible) v.flame.scale.set(1, 1, 0.45 + speed / 100);
        }
      } else {
        v.group.position.set(s.x, alive ? bob + Math.min(0.25, speed * 0.006) : Math.max(-2, v.group.position.y - dt * 0.8), s.z);
        v.group.rotation.y = -s.h;
        v.group.rotation.z = alive ? s.lean || 0 : clamp(v.group.rotation.z + dt * 1.5, -2, 2);
        v.group.rotation.x = clamp(speed * 0.004, -0.1, 0.25);
        v.rig.rotation.y = (s.lean || 0) * 0.3;
      }
      const aim = clamp(s.aimYaw || 0, -1.4, 1.4);
      v.baz.rotation.y += (-aim - v.baz.rotation.y) * Math.min(1, dt * 12);
      if (craft !== 'plane') v.baz.rotation.x = -(s.aimPitch || 0);
      v.wrap.visible = alive && (s.netT || 0) > 0;
      v.group.visible = true;
      v.alive = alive;
    }
    for (const [id, v] of this.map) {
      if (seen.has(id)) continue;
      this.scene.remove(v.group);
      if (v.tag?.sprite) v.tag.sprite.userData.dispose();
      this.map.delete(id);
    }
  }
}

export class RocketViews {
  constructor(scene, fx) {
    this.scene = scene;
    this.fx = fx;
    this.map = new Map();
  }
  apply(rockets, _dt) {
    const seen = new Set();
    const tmp = new THREE.Vector3();
    for (const r of rockets) {
      seen.add(r.id);
      let v = this.map.get(r.id);
      if (!v) {
        v = makeRocket();
        this.scene.add(v);
        this.map.set(r.id, v);
      }
      v.position.set(r.x, r.y, r.z);
      tmp.set(r.x - (r.vx || 0), r.y - (r.vy || 0), r.z - (r.vz || 0));
      v.lookAt(tmp);
      this.fx.fire.spawn(r.x, r.y, r.z, rand(-1, 1), rand(-1, 1), rand(-1, 1), 1, 0.7, 0.3, rand(0.6, 1.1), 0.18, { grow: 0.5 });
      this.fx.smoke.spawn(r.x, r.y, r.z, rand(-0.6, 0.6), rand(0, 1), rand(-0.6, 0.6), 0.85, 0.85, 0.85, rand(0.6, 1), rand(1, 1.8), { grow: 3.5, drag: 1, alpha: 0.55 });
    }
    for (const [id, mesh] of this.map) {
      if (seen.has(id)) continue;
      this.scene.remove(mesh);
      this.map.delete(id);
    }
  }
  remove(id) {
    const mesh = this.map.get(id);
    if (!mesh) return;
    this.scene.remove(mesh);
    this.map.delete(id);
  }
}

// Fishing nets in flight, spinning as they go.
export class NetViews {
  constructor(scene) {
    this.scene = scene;
    this.map = new Map();
  }
  apply(nets, dt) {
    const seen = new Set();
    for (const n of nets) {
      seen.add(n.id);
      let v = this.map.get(n.id);
      if (!v) {
        v = makeNet();
        this.scene.add(v);
        this.map.set(n.id, v);
      }
      v.position.set(n.x, n.y, n.z);
      v.rotation.y += dt * 9;
    }
    for (const [id, mesh] of this.map) {
      if (seen.has(id)) continue;
      this.scene.remove(mesh);
      this.map.delete(id);
    }
  }
}

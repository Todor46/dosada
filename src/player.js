import * as THREE from 'three';
import { makeSurfer, makeJet, makeBoatMesh, paintJet } from './models.js';
import { clamp } from './geo.js';
import { MAG, MAX_BOOST, PLANE, stepPlayer, isPlane, noseDir, orientPlane, planeBasis } from './sim/step.js';

export { MAG, MAX_BOOST };

const tmpM = new THREE.Vector3();

export class Player {
  constructor(scene) {
    this.group = new THREE.Group();
    this.group.rotation.order = 'YXZ';
    this.board = makeSurfer();
    this.jet = makeJet();
    this.jet.group.visible = false;
    this.group.add(this.board.group, this.jet.group);
    this.craft = 'paddle';
    this.team = '';
    this.rig = this.board.rig;
    this.baz = this.board.baz;
    this.aimYaw = 0; // bazooka yaw relative to the board (follows mouse look)
    this.alt = 0;
    this.pitch = 0;
    this.roll = 0;
    scene.add(this.group);
    this.reset(0, 0, 0);
  }
  setCraft(craft) {
    const next = craft === 'plane' ? 'plane' : 'paddle';
    this.craft = next;
    const jet = next === 'plane';
    this.board.group.visible = !jet;
    this.jet.group.visible = jet;
    this.rig = jet ? this.jet.rig : this.board.rig;
    this.baz = jet ? this.jet.baz : this.board.baz;
    if (jet) this.setTeam(this.team);
    if (jet && this.boatMesh) {
      this.group.remove(this.boatMesh);
      this.boatMesh.traverse((o) => o.isMesh && o.geometry && o.geometry.dispose());
      this.boatMesh = null;
      this.disKey = '';
    }
  }
  setTeam(team) {
    this.team = team === 'red' || team === 'blue' ? team : '';
    paintJet(this.jet.group, this.team);
  }
  reset(x, z, h) {
    const jet = this.craft === 'plane';
    Object.assign(this, {
      x,
      z,
      h,
      y: 0,
      alt: jet ? PLANE.spawnAlt : 0,
      pitch: 0,
      roll: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      speed: jet ? PLANE.spawnSpeed : 0,
      kx: 0,
      kz: 0,
      health: 100,
      ammo: MAG,
      reload: 0,
      cool: 0,
      lean: 0,
      hurtT: 99,
      alive: true,
      airT: 0,
      fallV: 0,
    });
    this.group.visible = true;
    if (jet) {
      orientPlane(this, h);
      this.group.quaternion.set(this.qx, this.qy, this.qz, this.qw);
    } else {
      this.group.quaternion.identity();
      this.group.rotation.set(0, -h, 0);
    }
  }
  // Smuggler Run: driving a stolen boat. Swap the surfer for that boat's model.
  setDisguise(d) {
    if (isPlane(this)) {
      if (this.boatMesh) this.setCraft('plane');
      return;
    }
    const key = d ? d.kind + '|' + d.len.toFixed(1) : '';
    if (key === (this.disKey || '')) return;
    this.disKey = key;
    if (this.boatMesh) {
      this.group.remove(this.boatMesh);
      this.boatMesh.traverse((o) => o.isMesh && o.geometry && o.geometry.dispose());
      this.boatMesh = null;
    }
    this.rig.visible = !d;
    if (d) {
      this.boatMesh = makeBoatMesh(d.kind, d.len, d.beam).group;
      this.group.add(this.boatMesh);
    }
  }
  forward() {
    return { x: Math.sin(this.h), z: -Math.cos(this.h) };
  }
  muzzle(out = new THREE.Vector3()) {
    if (isPlane(this)) {
      const dir = noseDir(this);
      const nose = 8.2;
      const alt = this.group.position.y;
      return out.set(this.group.position.x + dir.x * nose, alt + dir.y * nose, this.group.position.z + dir.z * nose);
    }
    this.group.updateMatrixWorld(true);
    return this.baz.localToWorld(out.copy(tmpM.set(0, 0, -0.85)));
  }
  damage(n) {
    if (!this.alive) return;
    this.health = Math.max(0, this.health - n);
    this.hurtT = 0;
    if (this.health <= 0) this.alive = false;
  }
  knock(dx, dz, power) {
    const d = Math.hypot(dx, dz) || 1;
    this.kx += (dx / d) * power;
    this.kz += (dz / d) * power;
  }
  /** returns impact speed if we hit the shore. Movement matches the server tick. */
  update(dt, input, world, t) {
    const bonk = stepPlayer(this, dt, input, world);
    this.pose(dt, t, input, 0);
    return bonk;
  }
  // ex is seconds of motion to draw ahead of the last fixed step, so 20 Hz physics still looks smooth
  pose(dt, t, input, ex = 0) {
    if (isPlane(this)) {
      const nose = planeBasis(this).nose;
      const ox = nose.x * this.speed * ex;
      const oy = nose.y * this.speed * ex;
      const oz = nose.z * this.speed * ex;
      this.group.position.set(this.x + ox, (this.alt || 0) + oy, this.z + oz);
      this.group.quaternion.set(this.qx || 0, this.qy || 0, this.qz || 0, this.qw == null ? 1 : this.qw);
      const a = clamp(this.aimYaw, -1.4, 1.4);
      this.baz.rotation.y += (-a - this.baz.rotation.y) * Math.min(1, dt * 12);
      const flame = this.jet.flame;
      const lit = this.alive && this.speed > 8;
      flame.visible = lit;
      if (lit) flame.scale.set(1, 1, 0.45 + this.speed / 100 + (input && input.up ? 0.7 : 0));
      return;
    }
    const bob = Math.sin(t * 2.1) * 0.08 + Math.sin(t * 3.3 + 1) * 0.05;
    this.y = this.alive ? bob + Math.min(0.25, this.speed * 0.006) : this.y - dt * 0.8;
    const f = this.forward();
    const ox = (f.x * this.speed + this.kx) * ex;
    const oz = (f.z * this.speed + this.kz) * ex;
    this.group.position.set(this.x + ox, this.y, this.z + oz);
    this.group.rotation.y = -this.h;
    const tilt = this.boatMesh ? 0.08 : 1; // a ferry shouldn't carve like a surfboard
    this.group.rotation.z = this.alive ? this.lean * tilt : clamp(this.group.rotation.z + dt * 1.5, -2, 2);
    this.group.rotation.x = clamp(this.speed * 0.004 + (input && input.up ? 0.04 : 0), -0.1, 0.25) + Math.sin(t * 2.6) * 0.03;
    this.rig.rotation.y = this.lean * 0.3;
    const a = clamp(this.aimYaw, -1.4, 1.4);
    this.baz.rotation.y += (-a - this.baz.rotation.y) * Math.min(1, dt * 12);
    this.baz.rotation.x = -(this.aimPitch || 0);
  }
}

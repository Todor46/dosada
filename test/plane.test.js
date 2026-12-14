import test from 'node:test';
import assert from 'node:assert/strict';
import { freshPlayer, stepPlayer, PLANE, planeBasis, planeAero } from '../src/sim/step.js';

const dt = 0.05;
const flat = { up: false, down: false, left: false, right: false, boost: false, fire: false, net: false, act: false, rudderL: false, rudderR: false, pitchUp: false, pitchDown: false };

function sea() {
  return { isWater: () => true, heightAt: () => -12 };
}
function hill(h) {
  return { isWater: () => false, heightAt: () => h };
}

function jet(over = sea()) {
  const p = freshPlayer(0, 0, 0);
  p.craft = 'plane';
  p.playing = true;
  p.alt = PLANE.spawnAlt;
  p.speed = PLANE.spawnSpeed;
  return { p, over };
}

test('a level jet holds altitude and flies forward', () => {
  const { p, over } = jet();
  for (let i = 0; i < 40; i++) stepPlayer(p, dt, { ...flat, up: true }, over);
  assert.equal(p.alive, true);
  assert.ok(p.alt > 40, `alt ${p.alt}`);
  assert.ok(p.z < -10, `z ${p.z}`);
  assert.ok(p.speed > PLANE.spawnSpeed);
});

test('holding left can roll the canopy through upside down', () => {
  const { p, over } = jet();
  let inverted = 1;
  for (let i = 0; i < 80; i++) {
    stepPlayer(p, dt, { ...flat, left: true, up: true }, over);
    inverted = Math.min(inverted, planeBasis(p).up.y);
  }
  assert.ok(inverted < -0.5, `canopy up ${inverted}`);
  assert.ok(p.alt > 40, `alt ${p.alt}`);
  assert.equal(p.alive, true);
});

test('pitch toward the canopy climbs upright and dives when inverted', () => {
  const level = jet();
  const alt0 = level.p.alt;
  for (let i = 0; i < 8; i++) stepPlayer(level.p, dt, { ...flat, pitchUp: true, up: true }, level.over);
  assert.ok(level.p.alt > alt0 + 2, `level alt ${level.p.alt}`);

  const inv = jet();
  inv.p.qx = 0;
  inv.p.qy = 0;
  inv.p.qz = 1;
  inv.p.qw = 0;
  assert.ok(planeBasis(inv.p).up.y < -0.9, `setup up ${planeBasis(inv.p).up.y}`);
  const alt1 = inv.p.alt;
  for (let i = 0; i < 8; i++) stepPlayer(inv.p, dt, { ...flat, pitchUp: true, up: true }, inv.over);
  assert.ok(inv.p.alt < alt1 - 1, `inverted alt ${inv.p.alt} from ${alt1}`);
});

test('left rolls the wings and does not yaw the nose', () => {
  const { p, over } = jet();
  const h0 = p.h;
  for (let i = 0; i < 16; i++) stepPlayer(p, dt, { ...flat, left: true, up: true }, over);
  assert.ok(planeBasis(p).up.y < 0.85, `canopy ${planeBasis(p).up.y}`);
  assert.ok(Math.abs(p.h - h0) < 0.05, `heading ${p.h}`);
  assert.equal(p.alive, true);
});

test('rudder yaws the nose', () => {
  const { p, over } = jet();
  for (let i = 0; i < 10; i++) stepPlayer(p, dt, { ...flat, rudderL: true, up: true }, over);
  assert.ok(p.h < -0.05, `heading ${p.h}`);
});

test('holding climb loops over the top instead of stopping', () => {
  const { p, over } = jet();
  p.alt = 400;
  let climbed = false;
  let overTheTop = false;
  for (let i = 0; i < 50; i++) {
    stepPlayer(p, dt, { ...flat, pitchUp: true, up: true }, over);
    if (planeBasis(p).nose.y > 0.8) climbed = true;
    if (climbed && planeBasis(p).nose.y < -0.5) overTheTop = true;
  }
  assert.equal(climbed, true);
  assert.equal(overTheTop, true);
  assert.equal(p.alive, true);
});

test('holding dive pitches into the sea and ditches, level and half under', () => {
  const { p, over } = jet();
  p.alt = 8;
  let splashed = false;
  for (let i = 0; i < 80 && !p.ditchHold; i++) {
    const r = stepPlayer(p, dt, { ...flat, pitchDown: true }, over);
    if (r === 'splash') splashed = true;
  }
  assert.equal(splashed, true);
  assert.equal(p.alive, true);
  assert.equal(p.ditchHold, 1);
  assert.ok(planeBasis(p).up.y > 0.9, `up ${planeBasis(p).up.y}`);
  assert.ok(p.alt < 0, `alt ${p.alt}`);
  assert.equal(stepPlayer(p, dt, flat, over), 'board');
});

test('up arrow climbs and holds when released', () => {
  const { p, over } = jet();
  p.speed = 90; // fast enough that a short pull stays above the stall
  const start = p.alt;
  for (let i = 0; i < 20; i++) stepPlayer(p, dt, { ...flat, pitchUp: true }, over);
  const climbed = p.alt;
  for (let i = 0; i < 30; i++) stepPlayer(p, dt, flat, over);
  const nose = p.pitch;
  for (let i = 0; i < 8; i++) stepPlayer(p, dt, flat, over);
  assert.ok(climbed > start + 5, `alt ${climbed}`);
  assert.ok(Math.abs(p.pitch - nose) < 0.02);
});

test('flying into a hill crashes, clearing it does not', () => {
  const low = jet(hill(80));
  low.p.alt = 40;
  assert.equal(stepPlayer(low.p, dt, flat, low.over), 'crash');
  assert.equal(low.p.alive, false);

  const high = jet(hill(30));
  high.p.alt = 50;
  assert.equal(stepPlayer(high.p, dt, flat, high.over), 0);
  assert.equal(high.p.alive, true);
});

test('a parked jet in the lobby is not stepped into the ground', () => {
  const { p, over } = jet();
  p.playing = false;
  p.alt = 0;
  assert.equal(stepPlayer(p, dt, { ...flat, pitchDown: true }, over), 0);
  assert.equal(p.alive, true);
});

test('a climb spends speed and a dive pays it back', () => {
  const climb = jet();
  climb.p.speed = 90;
  climb.p.qx = Math.sin(0.45);
  climb.p.qw = Math.cos(0.45);
  const level = jet();
  level.p.speed = 90;
  for (let i = 0; i < 40; i++) {
    stepPlayer(climb.p, dt, { ...flat, up: true }, climb.over);
    stepPlayer(level.p, dt, { ...flat, up: true }, level.over);
  }
  assert.ok(climb.p.speed < level.p.speed - 8, `climb ${climb.p.speed} level ${level.p.speed}`);

  const dive = jet();
  dive.p.alt = 400;
  dive.p.speed = 50;
  const pitch = -1.05;
  dive.p.qx = Math.sin(pitch / 2);
  dive.p.qw = Math.cos(pitch / 2);
  for (let i = 0; i < 40; i++) stepPlayer(dive.p, dt, flat, dive.over);
  assert.ok(dive.p.speed > 58, `dive speed ${dive.p.speed}`);
});

test('a jet cannot hang in the sky once it gets slow', () => {
  const { p, over } = jet();
  p.alt = 400;
  p.speed = 34;
  for (let i = 0; i < 200 && p.alive; i++) stepPlayer(p, dt, flat, over);
  assert.equal(p.alive, true);
  assert.ok(p.alt < 340, `alt ${p.alt}`);
  assert.ok(p.speed > 12, `speed ${p.speed}`);
  assert.ok(planeBasis(p).nose.y < -0.15, `nose ${planeBasis(p).nose.y}`);
});

test('holding the brake drops the jet instead of parking it', () => {
  const { p, over } = jet();
  p.alt = 250;
  p.speed = 60;
  for (let i = 0; i < 120 && p.alive; i++) stepPlayer(p, dt, { ...flat, down: true }, over);
  assert.ok(p.alt < 210, `alt ${p.alt}`);
});

test('a stall falls faster the longer it lasts', () => {
  const { p, over } = jet();
  p.alt = 800;
  p.speed = 8;
  const early = p.alt;
  for (let i = 0; i < 20 && p.alive; i++) stepPlayer(p, dt, flat, over);
  const mid = p.alt;
  const gained = p.fallV;
  for (let i = 0; i < 20 && p.alive; i++) stepPlayer(p, dt, flat, over);
  const late = p.alt;
  assert.ok(gained < -4, `early fall ${gained}`);
  assert.ok(p.fallV < gained - 4, `fall ${p.fallV} from ${gained}`);
  assert.ok(mid - late > early - mid, `drop ${(early - mid).toFixed(1)} then ${(mid - late).toFixed(1)}`);
});

test('throttle brings a stall back before the ground', () => {
  const { p, over } = jet();
  p.alt = 400;
  p.speed = 16;
  for (let i = 0; i < 80 && p.alive; i++) stepPlayer(p, dt, { ...flat, up: true }, over);
  assert.equal(p.alive, true);
  assert.ok(p.speed > PLANE.stall, `speed ${p.speed}`);
  assert.equal(planeAero(p).state, 'fly');
});

test('stall warning sits above the stall and bank raises both', () => {
  const { p, over } = jet();
  p.speed = PLANE.stall + 2;
  assert.equal(planeAero(p).state, 'warn');
  p.speed = PLANE.stallWarn + 4;
  assert.equal(planeAero(p).state, 'fly');
  p.speed = PLANE.stall - 4;
  assert.equal(planeAero(p).state, 'stall');

  p.speed = 80;
  const level = planeAero(p).vs;
  for (let i = 0; i < 18; i++) stepPlayer(p, dt, { ...flat, left: true, up: true }, over);
  const banked = planeAero(p);
  assert.ok(Math.abs(planeBasis(p).right.y) > 0.4, `wing ${planeBasis(p).right.y}`);
  assert.ok(banked.vs > level + 3, `vs ${banked.vs} from ${level}`);
});

test('the paddle still bonks the shore instead of crashing', () => {
  const p = freshPlayer(0, 0, 0);
  p.playing = true;
  p.speed = 20;
  const world = { isWater: () => false, heightAt: () => 40 };
  const bonk = stepPlayer(p, dt, { ...flat, up: true }, world);
  assert.equal(typeof bonk, 'number');
  assert.equal(p.alive, true);
});

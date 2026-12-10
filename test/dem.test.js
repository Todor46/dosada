import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseDem } from '../src/sim/dem.js';
import { buildWaterMask, CELL } from '../src/sim/watermask.js';

const bytes = fs.readFileSync(new URL('../data/boka-dem.bin', import.meta.url));
const dem = parseDem(bytes);
const between = (v, lo, hi, msg) => assert.ok(v >= lo && v <= hi, `${msg}: ${v.toFixed(1)} not in ${lo}..${hi}`);

test('baked DEM covers the game box plus the terrain margin', () => {
  assert.ok(dem.north >= 42.59 && dem.south <= 42.31, `lat ${dem.south}..${dem.north}`);
  assert.ok(dem.west <= 18.41 && dem.east >= 18.87, `lon ${dem.west}..${dem.east}`);
});

test('real spot heights', () => {
  between(dem.heightAtGeo(42.399, 18.818), 1500, 1800, 'Lovćen summit area');
  between(dem.heightAtGeo(42.4485, 18.731), 550, 800, 'Vrmac ridge between Kotor and Tivat bays');
  between(dem.heightAtGeo(42.43, 18.66), -2, 2, 'middle of Tivat bay');
  between(dem.heightAtGeo(42.37, 18.5), -2, 2, 'open sea off the bay entrance');
});

test('parses a Node Buffer at an offset and a plain ArrayBuffer the same', () => {
  // copy into the middle of a bigger buffer, like Node's pooled small Buffers
  const big = Buffer.alloc(bytes.length + 13);
  bytes.copy(big, 7);
  const offset = parseDem(big.subarray(7, 7 + bytes.length));
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length);
  const plain = parseDem(ab);
  for (const [lat, lon] of [[42.399, 18.818], [42.45, 18.7], [42.31, 18.41]]) {
    assert.equal(offset.heightAtGeo(lat, lon), dem.heightAtGeo(lat, lon));
    assert.equal(plain.heightAtGeo(lat, lon), dem.heightAtGeo(lat, lon));
  }
  assert.throws(() => parseDem(new ArrayBuffer(10)));
  assert.throws(() => parseDem(Buffer.from('not a dem file at all, just text that is long enough....')));
});

test('heights clamp at the edges of the grid', () => {
  assert.equal(dem.heightAtGeo(50, 18.6), dem.heightAtGeo(dem.north, 18.6));
  assert.equal(dem.heightAtGeo(42.45, 0), dem.heightAtGeo(42.45, dem.west));
});

test('with a DEM, land stays above the waterline and the seabed is unchanged', () => {
  // the hand-drawn fallback bay, so this doesn't need the cached OSM coastline
  const synth = buildWaterMask(null);
  const real = buildWaterMask(null, dem);
  assert.equal(synth.demSource, 'synthetic');
  assert.equal(real.demSource, 'copernicus');
  let land = 0,
    wet = 0;
  for (let j = 0; j < real.rows; j += 7)
    for (let i = 0; i < real.cols; i += 7) {
      const x = real.xmin + (i + 0.5) * CELL,
        z = real.zmin + (j + 0.5) * CELL;
      const h = real.heightAt(x, z);
      if (real.water[j * real.cols + i]) {
        assert.equal(h, synth.heightAt(x, z));
        wet++;
      } else {
        assert.ok(h >= 2.5, `land at ${i},${j} is ${h}`);
        land++;
      }
    }
  assert.ok(land > 1000 && wet > 1000);
  // and it is real relief, not the noise: high ground well above the synthetic shore
  let max = 0;
  for (let j = 0; j < real.rows; j += 20) for (let i = 0; i < real.cols; i += 20) max = Math.max(max, real.heightAt(real.xmin + i * CELL, real.zmin + j * CELL));
  assert.ok(max > 1000, `max ${max}`);
});

test('the margin outside the mask is sea where the DEM says sea, not flat land', () => {
  const real = buildWaterMask(null, dem);
  // open Adriatic south-west of the box
  for (const [dx, dz] of [[-2000, 1000], [-3000, 3000], [0, 3000]]) {
    const h = real.heightAt(real.xmin + dx, real.zmin + real.H + dz);
    assert.ok(h < 0, `SW margin ${dx},${dz}: ${h}`);
  }
  // Lovćen side, east of the box: mountains
  assert.ok(real.heightAt(real.xmin + real.W + 1500, real.zmin + real.H * 0.4) > 500);
});

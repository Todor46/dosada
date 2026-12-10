// Coastline -> water mask + distance field + terrain heights. No canvas and no Three.js, so Node and
// the browser agree. Land heights come from the real DEM (sim/dem.js) when we have it, else from noise.
import { BBOX, toWorld, toGeo, PLACES, clamp } from '../geo.js';
import { fbm } from '../noise.js';

export const CELL = 15; // metres per mask cell
const SHORE = 2.5; // land height at the waterline
// Land climbs from SHORE to the DEM height over this many metres. The DEM's 90 m coast doesn't match
// OSM's; this hides the seam without flattening the steep slopes above Kotor and Perast.
const SHORE_BLEND = 75;

// dem: optional parseDem() result. Without it the land is synthetic (fbm noise).
export function buildWaterMask(ways, dem = null) {
  const nw = toWorld(BBOX.north, BBOX.west);
  const se = toWorld(BBOX.south, BBOX.east);
  const xmin = nw.x,
    zmin = nw.z;
  const W = se.x - xmin,
    H = se.z - zmin;
  const cols = Math.ceil(W / CELL),
    rows = Math.ceil(H / CELL),
    n = cols * rows;
  const toPx = (lat, lon) => {
    const p = toWorld(lat, lon);
    return [(p.x - xmin) / CELL, (p.z - zmin) / CELL];
  };

  let water = null;
  let source = 'osm';
  if (ways && ways.length) {
    water = maskFromCoastline(ways, cols, rows, toPx);
    let c = 0;
    for (let i = 0; i < n; i++) c += water[i];
    const frac = c / n;
    if (frac < 0.03 || frac > 0.8) water = null;
  }
  if (!water) {
    water = fallbackMask(cols, rows, toPx);
    source = 'fallback';
  }

  let wet = 0;
  for (let i = 0; i < n; i++) wet += water[i];

  const landDist = chamfer(water, cols, rows);
  const notWater = new Uint8Array(n);
  for (let i = 0; i < n; i++) notWater[i] = water[i] ? 0 : 1;
  const waterDist = chamfer(notWater, cols, rows);

  const cellOf = (x, z) => {
    const i = Math.floor((x - xmin) / CELL),
      j = Math.floor((z - zmin) / CELL);
    if (i < 0 || j < 0 || i >= cols || j >= rows) return -1;
    return j * cols + i;
  };
  const cellClamped = (x, z) => {
    const i = clamp(Math.floor((x - xmin) / CELL), 0, cols - 1);
    const j = clamp(Math.floor((z - zmin) / CELL), 0, rows - 1);
    return j * cols + i;
  };

  // The DEM has no bathymetry, so the sea floor is invented everywhere: deeper away from shore.
  const seabed = (k) => -6 - Math.min(35, waterDist[k] * CELL * 0.08);
  const xmax = xmin + cols * CELL,
    zmax = zmin + rows * CELL;

  function demHeight(x, z) {
    const g = toGeo(x, z);
    return dem.heightAtGeo(g.lat, g.lon);
  }

  function realHeightAt(x, z) {
    const k = cellClamped(x, z);
    if (x >= xmin && z >= zmin && x < xmax && z < zmax) {
      if (water[k]) return seabed(k);
      // clamp: land the DEM calls sea (OSM coast further out) must stay above the water plane
      const h = Math.max(SHORE, demHeight(x, z));
      const t = Math.min(1, (landDist[k] * CELL) / SHORE_BLEND);
      return SHORE + (h - SHORE) * t * t * (3 - 2 * t);
    }
    // Margin outside the mask: no coastline here, so the DEM decides land and sea (it reads ~0 on
    // water). Sea continues the edge cell's seabed if that is water, else deepens with distance.
    const h = demHeight(x, z);
    if (h > 0.5) return Math.max(SHORE, h);
    if (water[k]) return seabed(k);
    const out = Math.max(xmin - x, x - xmax, zmin - z, z - zmax, 0);
    return -6 - Math.min(35, out * 0.08);
  }

  function syntheticHeightAt(x, z) {
    const k = cellClamped(x, z);
    if (water[k]) return seabed(k);
    const d = landDist[k] * CELL;
    const big = fbm(x * 0.00021 + 3.1, z * 0.00021 - 7.7, 4);
    const maxH = 160 + 1250 * Math.max(0, big - 0.25);
    const rise = 1 - Math.exp(-Math.pow(d / 900, 1.3));
    const detail = fbm(x * 0.0017, z * 0.0017, 3) - 0.5;
    return SHORE + maxH * rise + detail * 140 * Math.min(1, d / 300);
  }
  const heightAt = dem ? realHeightAt : syntheticHeightAt;

  const api = {
    source,
    // where the land heights came from: the Copernicus DEM, or noise if the baked file was missing
    demSource: dem ? 'copernicus' : 'synthetic',
    waterFrac: wet / n,
    xmin,
    zmin,
    W,
    H,
    cols,
    rows,
    CELL,
    water,
    landDist,
    waterDistField: waterDist,
    heightAt,
    isWater(x, z) {
      const k = cellOf(x, z);
      return k >= 0 && water[k] === 1;
    },
    waterDist(x, z) {
      const k = cellOf(x, z);
      return k >= 0 && water[k] ? waterDist[k] * CELL : 0;
    },
    nearestWater(x, z, minDist = 20, maxCells = 120) {
      const ci = Math.floor((x - xmin) / CELL),
        cj = Math.floor((z - zmin) / CELL);
      for (let r = 0; r <= maxCells; r++) {
        let best = null,
          bd = Infinity;
        for (let dj = -r; dj <= r; dj++)
          for (let di = -r; di <= r; di++) {
            if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
            const i = ci + di,
              j = cj + dj;
            if (i < 0 || j < 0 || i >= cols || j >= rows) continue;
            const k = j * cols + i;
            if (water[k] && waterDist[k] * CELL >= minDist) {
              const d = di * di + dj * dj;
              if (d < bd) {
                bd = d;
                best = { x: xmin + (i + 0.5) * CELL, z: zmin + (j + 0.5) * CELL };
              }
            }
          }
        if (best) return best;
      }
      return null;
    },
    randomWaterPoint(minDist = 60, cx = null, cz = null, rMin = 0, rMax = Infinity, rng = Math.random, depth = 0) {
      for (let t = 0; t < 3000; t++) {
        let x, z;
        if (cx !== null) {
          const a = rng() * Math.PI * 2;
          const r = rMin + rng() * (Math.min(rMax, 20000) - rMin);
          x = cx + Math.sin(a) * r;
          z = cz + Math.cos(a) * r;
        } else {
          x = xmin + rng() * W;
          z = zmin + rng() * H;
        }
        if (api.waterDist(x, z) >= minDist) return { x, z };
      }
      if (depth > 3) return { x: xmin + W * 0.5, z: zmin + H * 0.5 };
      return api.randomWaterPoint(minDist * 0.5, null, null, 0, Infinity, rng, depth + 1);
    },
  };
  return api;
}

function maskFromCoastline(ways, cols, rows, toPx) {
  const n = cols * rows;
  const barrier = new Uint8Array(n);
  for (const way of ways) {
    for (let k = 1; k < way.length; k++) {
      const [x0, y0] = toPx(way[k - 1][1], way[k - 1][0]);
      const [x1, y1] = toPx(way[k][1], way[k][0]);
      stroke(barrier, cols, rows, x0, y0, x1, y1, 1.25);
    }
  }
  const water = new Uint8Array(n);
  const stack = new Int32Array(n);
  for (const [lat, lon] of PLACES.seaSeeds) {
    const [px, py] = toPx(lat, lon);
    const s = Math.floor(py) * cols + Math.floor(px);
    if (s < 0 || s >= n || barrier[s] || water[s]) continue;
    let sp = 0;
    stack[sp++] = s;
    water[s] = 1;
    while (sp) {
      const i = stack[--sp];
      const x = i % cols;
      if (x > 0 && !water[i - 1] && !barrier[i - 1]) (water[i - 1] = 1), (stack[sp++] = i - 1);
      if (x < cols - 1 && !water[i + 1] && !barrier[i + 1]) (water[i + 1] = 1), (stack[sp++] = i + 1);
      if (i >= cols && !water[i - cols] && !barrier[i - cols]) (water[i - cols] = 1), (stack[sp++] = i - cols);
      if (i < n - cols && !water[i + cols] && !barrier[i + cols]) (water[i + cols] = 1), (stack[sp++] = i + cols);
    }
  }
  return water;
}

// Rough hand-drawn Boka shape, only used if the coastline download fails.
function fallbackMask(cols, rows, toPx) {
  const water = new Uint8Array(cols * rows);
  const a = toPx(42.385, 18.4),
    b = toPx(42.3, 18.66);
  fillRect(water, cols, rows, a[0], a[1], b[0] - a[0], b[1] - a[1]);
  const line = (pts, w) => {
    const radius = w / CELL / 2;
    for (let k = 1; k < pts.length; k++) {
      const [x0, y0] = toPx(pts[k - 1][0], pts[k - 1][1]);
      const [x1, y1] = toPx(pts[k][0], pts[k][1]);
      stroke(water, cols, rows, x0, y0, x1, y1, radius);
    }
  };
  line([[42.38, 18.55], [42.415, 18.555], [42.437, 18.575], [42.44, 18.6], [42.433, 18.615]], 2200);
  line([[42.433, 18.615], [42.425, 18.64]], 650);
  line([[42.425, 18.64], [42.415, 18.67], [42.43, 18.69], [42.448, 18.685]], 3000);
  line([[42.448, 18.685], [42.458, 18.68]], 380);
  line([[42.458, 18.68], [42.475, 18.685], [42.49, 18.7], [42.51, 18.695]], 1600);
  line([[42.485, 18.71], [42.475, 18.74], [42.455, 18.755], [42.432, 18.765]], 1300);
  return water;
}

function fillRect(mask, cols, rows, x, y, w, h) {
  let x0 = Math.floor(Math.min(x, x + w)),
    x1 = Math.ceil(Math.max(x, x + w));
  let y0 = Math.floor(Math.min(y, y + h)),
    y1 = Math.ceil(Math.max(y, y + h));
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > cols) x1 = cols;
  if (y1 > rows) y1 = rows;
  for (let j = y0; j < y1; j++) {
    const row = j * cols;
    for (let i = x0; i < x1; i++) mask[row + i] = 1;
  }
}

// Round stroke. Radius is in cells, matching a canvas lineWidth of radius*2.
function stroke(mask, cols, rows, x0, y0, x1, y1, radius) {
  const dx = x1 - x0,
    dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  const steps = Math.max(1, Math.ceil(len * 2));
  const r2 = radius * radius;
  const pad = radius + 1;
  for (let s = 0; s <= steps; s++) {
    const cx = x0 + (dx * s) / steps;
    const cy = y0 + (dy * s) / steps;
    const i0 = Math.max(0, Math.floor(cx - pad));
    const i1 = Math.min(cols - 1, Math.floor(cx + pad));
    const j0 = Math.max(0, Math.floor(cy - pad));
    const j1 = Math.min(rows - 1, Math.floor(cy + pad));
    for (let j = j0; j <= j1; j++) {
      const row = j * cols;
      const py = j + 0.5 - cy;
      for (let i = i0; i <= i1; i++) {
        const px = i + 0.5 - cx;
        if (px * px + py * py <= r2) mask[row + i] = 1;
      }
    }
  }
}

// two-pass chamfer distance: distance (cells) from each cell to the nearest cell where src=1
function chamfer(src, cols, rows) {
  const n = cols * rows;
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = src[i] ? 0 : 1e9;
  const D = 1.4142;
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      let v = d[i];
      if (v === 0) continue;
      if (x > 0) v = Math.min(v, d[i - 1] + 1);
      if (y > 0) {
        v = Math.min(v, d[i - cols] + 1);
        if (x > 0) v = Math.min(v, d[i - cols - 1] + D);
        if (x < cols - 1) v = Math.min(v, d[i - cols + 1] + D);
      }
      d[i] = v;
    }
  for (let y = rows - 1; y >= 0; y--)
    for (let x = cols - 1; x >= 0; x--) {
      const i = y * cols + x;
      let v = d[i];
      if (v === 0) continue;
      if (x < cols - 1) v = Math.min(v, d[i + 1] + 1);
      if (y < rows - 1) {
        v = Math.min(v, d[i + cols] + 1);
        if (x < cols - 1) v = Math.min(v, d[i + cols + 1] + D);
        if (x > 0) v = Math.min(v, d[i + cols - 1] + D);
      }
      d[i] = v;
    }
  return d;
}

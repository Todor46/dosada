// Bakes the real land heights of Boka into data/boka-dem.bin from a Copernicus DEM GLO-90 tile.
//   node tools/bake-terrain.js <Copernicus_DSM_COG_30_N42_00_E018_00_DEM.tif>
// Crops the tile to the game area plus the terrain margin, keeps the native 3 arc-second grid
// (no reprojection) and writes the format src/sim/dem.js reads: a 48-byte header, then Int16 LE
// heights in decimetres, row 0 = north.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromFile } from 'geotiff';
import { parseDem, DEM_MAGIC, DEM_VERSION, DEM_HEADER } from '../src/sim/dem.js';

// bbox 42.36-42.54 / 18.48-18.8 plus the 3.5 km mesh margin and slack; east far enough for Lovćen
const CROP = { south: 42.3, north: 42.6, west: 18.4, east: 18.88 };

const src = process.argv[2];
if (!src) {
  console.error('usage: node tools/bake-terrain.js <path-to-copernicus-tile.tif>');
  process.exit(1);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'data', 'boka-dem.bin');

const tiff = await fromFile(src);
const im = await tiff.getImage();
const W = im.getWidth(),
  H = im.getHeight();
const [rx, ry] = im.getResolution(); // ry is negative: rows go south
const tie = im.fileDirectory.getValue('ModelTiepoint');
if (!tie || tie.length !== 6) throw new Error('expected a single ModelTiepoint');
const keys = im.getGeoKeys() || {};
if (keys.GeographicTypeGeoKey && keys.GeographicTypeGeoKey !== 4326) throw new Error(`not WGS 84 lat/lon (EPSG ${keys.GeographicTypeGeoKey})`);
// The tiepoint ties raster point (I, J) to (lon, lat). With PixelIsArea (1, the default) raster
// point (0, 0) is the outer corner of the first pixel, so its centre is half a pixel in; with
// PixelIsPoint (2, what Copernicus uses) raster point (0, 0) is the first pixel's centre.
const isPoint = keys.GTRasterTypeGeoKey === 2;
const half = isPoint ? 0 : 0.5;
const lon0 = tie[3] + (half - tie[0]) * rx; // centre of pixel column 0
const lat0 = tie[4] + (half - tie[1]) * ry; // centre of pixel row 0
console.log(`tile ${W}x${H}, ${isPoint ? 'PixelIsPoint' : 'PixelIsArea'}, step ${rx} / ${ry} deg, first centre ${lat0}, ${lon0}`);

const c0 = Math.max(0, Math.floor((CROP.west - lon0) / rx)),
  c1 = Math.min(W - 1, Math.ceil((CROP.east - lon0) / rx));
const r0 = Math.max(0, Math.floor((CROP.north - lat0) / ry)),
  r1 = Math.min(H - 1, Math.ceil((CROP.south - lat0) / ry));
const cols = c1 - c0 + 1,
  rows = r1 - r0 + 1;
const ras = await im.readRasters({ window: [c0, r0, c1 + 1, r1 + 1], samples: [0] });
const band = ras[0];
const nodata = im.getGDALNoData();

const buf = Buffer.alloc(DEM_HEADER + cols * rows * 2);
buf.write(DEM_MAGIC, 0, 'ascii');
buf.writeUInt16LE(DEM_VERSION, 4);
buf.writeUInt16LE(0, 6);
buf.writeUInt32LE(cols, 8);
buf.writeUInt32LE(rows, 12);
buf.writeDoubleLE(lat0 + r0 * ry, 16); // centre of the first (north-west) sample
buf.writeDoubleLE(lon0 + c0 * rx, 24);
buf.writeDoubleLE(ry, 32); // lat step per row (negative)
buf.writeDoubleLE(rx, 40); // lon step per column
let min = Infinity,
  max = -Infinity,
  holes = 0;
for (let k = 0; k < cols * rows; k++) {
  let v = band[k];
  if (!Number.isFinite(v) || (nodata !== null && v === nodata) || v < -1000) {
    v = 0; // the tiles have no holes here, but sea level is the safe guess
    holes++;
  }
  min = Math.min(min, v);
  max = Math.max(max, v);
  buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 10))), DEM_HEADER + k * 2);
}
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, buf);
await tiff.close?.();

const dem = parseDem(buf);
const spot = (name, lat, lon) => console.log(`  ${name.padEnd(28)} ${lat}, ${lon}: ${dem.heightAtGeo(lat, lon).toFixed(1)} m`);
console.log(`wrote ${path.relative(root, out)}: ${cols}x${rows} samples, ${(buf.length / 1024).toFixed(0)} KB`);
console.log(`  covers lat ${dem.south.toFixed(5)}..${dem.north.toFixed(5)}, lon ${dem.west.toFixed(5)}..${dem.east.toFixed(5)}`);
console.log(`  heights ${min.toFixed(1)} .. ${max.toFixed(1)} m${holes ? `, ${holes} no-data samples set to 0` : ''}`);
spot('Lovćen (Jezerski vrh)', 42.399, 18.818);
spot('Lovćen (Štirovnik)', 42.394, 18.836);
spot('Vrmac ridge', 42.43, 18.73);
spot('Tivat bay', 42.43, 18.66);
spot('Orjen area', 42.56, 18.53);

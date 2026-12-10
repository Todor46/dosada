// Real land heights from the baked Copernicus DEM (data/boka-dem.bin, see tools/bake-terrain.js).
// Plain DataView maths, so Node and the browser read the same bytes into the same heights.
//
// File layout, little endian:
//   0  'BDEM'  4  u16 version  6  u16 reserved  8  u32 cols  12  u32 rows
//   16 f64 lat of the first sample centre (north-west)  24 f64 its lon
//   32 f64 lat step per row (negative: row 0 is north)  40 f64 lon step per column
//   48 Int16 heights in decimetres, cols*rows, row by row
export const DEM_MAGIC = 'BDEM';
export const DEM_VERSION = 1;
export const DEM_HEADER = 48;

// Accepts an ArrayBuffer (fetch) or a typed array / Node Buffer (which may sit at an offset in a
// bigger pooled ArrayBuffer). Throws on anything that doesn't look like our file.
export function parseDem(data) {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.length < DEM_HEADER) throw new Error('DEM file too short');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== DEM_MAGIC) throw new Error('not a DEM file');
  const version = dv.getUint16(4, true);
  if (version !== DEM_VERSION) throw new Error(`DEM version ${version} unsupported`);
  const cols = dv.getUint32(8, true),
    rows = dv.getUint32(12, true);
  const lat0 = dv.getFloat64(16, true),
    lon0 = dv.getFloat64(24, true);
  const dLat = dv.getFloat64(32, true),
    dLon = dv.getFloat64(40, true);
  if (cols < 2 || rows < 2 || bytes.length < DEM_HEADER + cols * rows * 2) throw new Error('DEM file truncated');
  // copy out so we don't depend on alignment of the source buffer
  const h = new Float32Array(cols * rows);
  for (let k = 0; k < h.length; k++) h[k] = dv.getInt16(DEM_HEADER + k * 2, true) / 10;

  // bilinear between sample centres, clamped to the edge samples outside the grid
  function heightAtGeo(lat, lon) {
    let fx = (lon - lon0) / dLon,
      fy = (lat - lat0) / dLat;
    fx = fx < 0 ? 0 : fx > cols - 1 ? cols - 1 : fx;
    fy = fy < 0 ? 0 : fy > rows - 1 ? rows - 1 : fy;
    const i = Math.min(cols - 2, Math.floor(fx)),
      j = Math.min(rows - 2, Math.floor(fy));
    const tx = fx - i,
      ty = fy - j;
    const k = j * cols + i;
    const a = h[k] + (h[k + 1] - h[k]) * tx;
    const b = h[k + cols] + (h[k + cols + 1] - h[k + cols]) * tx;
    return a + (b - a) * ty;
  }

  return {
    cols,
    rows,
    north: lat0,
    south: lat0 + (rows - 1) * dLat,
    west: lon0,
    east: lon0 + (cols - 1) * dLon,
    heightAtGeo,
  };
}

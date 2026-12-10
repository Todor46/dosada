// DOSADA relay server
// - serves the game (Vite middleware in dev, ./dist in --prod)
// - GET /api/coastline : real Boka Bay coastline from OpenStreetMap (Overpass), cached to ./cache
// - GET /api/terrain   : real land heights (data/boka-dem.bin, baked from Copernicus GLO-90), 404 if missing
// - WS  /ais           : live vessel positions relayed from aisstream.io (needs AISSTREAM_API_KEY)
// - WS  /game          : shared bay. Clients send inputs; the server ticks at 20 Hz. Also relays live
//                        weather frames (OPERA radar + Open-Meteo + METAR, see weather.js) and answers
//                        clock-sync pings so every client renders the same weather at the same moment.
// - GET /api/status    : AIS state, plus { weather: { state, source, seq, t } } and the TIME_OF_DAY setting
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { startAisTrail } from './aistrail.js';
import { startOpenWaters } from './openwaters.js';
import { startWeather, summarize } from './weather.js';
import { createGame } from './src/sim/game.js';
import { parseTimeOfDay } from './src/sim/sun.js';
import { parseDem } from './src/sim/dem.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
loadDotEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 5173);
const KEY = (process.env.AISSTREAM_API_KEY || '').trim();
// live vessel source: 'openwaters' (default, no key), 'aistrail' (no key, Nordic waters only),
// 'aisstream' (needs AISSTREAM_API_KEY) or 'none'
const PROVIDER = (process.env.AIS_PROVIDER || (KEY ? 'aisstream' : 'openwaters')).toLowerCase();
const PROD = process.argv.includes('--prod') || process.env.NODE_ENV === 'production';
// Boka Kotorska + the approach from the open sea
const BBOX = { south: 42.36, north: 42.54, west: 18.48, east: 18.8 };
const KEEP_MS = 3 * 3600 * 1000; // forget vessels not heard from in 3h
// Sky time for everyone: real (default), a fixed HH:MM Boka time (today, frozen) or +/-hours offset
const TIME_OF_DAY = parseTimeOfDay(process.env.TIME_OF_DAY, Date.now());
if (TIME_OF_DAY.error) console.warn('[time]', TIME_OF_DAY.error);
const { error: _timeError, ...timeSetting } = TIME_OF_DAY;
const CACHE = path.join(__dirname, 'cache');
fs.mkdirSync(CACHE, { recursive: true });

// ---------------------------------------------------------------- terrain
// Read once: the server's rocket-vs-hill checks and the browser's mesh use the same bytes.
const { bytes: demBytes, dem } = loadDem(path.join(__dirname, 'data', 'boka-dem.bin'));
function loadDem(file) {
  try {
    const bytes = fs.readFileSync(file);
    const dem = parseDem(bytes);
    console.log(`[terrain] ${dem.cols}x${dem.rows} Copernicus heights from ${path.relative(__dirname, file)}`);
    return { bytes, dem };
  } catch (e) {
    console.warn('[terrain] no real heights, using synthetic hills:', e.message);
    return { bytes: null, dem: null };
  }
}

// ---------------------------------------------------------------- coastline
let coastPromise = null;
async function getCoastline() {
  const file = path.join(CACHE, 'coastline.json');
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const q = '[out:json][timeout:90];way["natural"="coastline"](42.28,18.38,42.62,18.9);out geom;';
  const mirrors = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];
  let lastErr;
  const attempts = mirrors.flatMap((url) => [
    [url + '?data=' + encodeURIComponent(q), { method: 'GET' }],
    [url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }],
  ]);
  for (const [url, opts] of attempts) {
    try {
      console.log(`[coast] ${opts.method} ${url.split('?')[0]}`);
      const res = await fetch(url, {
        ...opts,
        headers: { ...(opts.headers || {}), 'User-Agent': 'dosada-game/1.0 (hobby three.js game)', Accept: 'application/json' },
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
      const j = await res.json();
      const ways = j.elements
        .filter((e) => e.type === 'way' && e.geometry)
        .map((e) => e.geometry.map((g) => [+g.lon.toFixed(5), +g.lat.toFixed(5)]));
      if (!ways.length) throw new Error('no coastline ways returned');
      const out = { source: 'OpenStreetMap contributors (ODbL)', fetched: new Date().toISOString(), ways };
      fs.writeFileSync(file, JSON.stringify(out));
      console.log(`[coast] cached ${ways.length} coastline ways`);
      return out;
    } catch (e) {
      lastErr = e;
      console.warn('[coast] failed:', e.message, e.cause ? `(${e.cause.code || e.cause.message})` : '');
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------- AIS relay
const vessels = new Map(); // mmsi -> record
const ais = { state: PROVIDER === 'none' || (PROVIDER === 'aisstream' && !KEY) ? 'nokey' : 'connecting', msg: '', count: 0, lastAt: 0, error: '', attribution: '' };
const SOURCE_NAME = { openwaters: 'Open Waters AIS', aistrail: 'AIS Trail', aisstream: 'aisstream.io' }[PROVIDER] || 'none';
let aisSocket = null;
let backoff = 2000;

function loadSnapshot() {
  try {
    const snap = JSON.parse(fs.readFileSync(path.join(CACHE, 'vessels.json'), 'utf8'));
    for (const v of snap) if (Date.now() - v.posT < KEEP_MS) vessels.set(v.mmsi, v);
    if (vessels.size) console.log(`[ais] restored ${vessels.size} recently seen vessels`);
  } catch {}
}
function saveSnapshot() {
  try {
    fs.writeFileSync(path.join(CACHE, 'vessels.json'), JSON.stringify([...vessels.values()].filter((v) => v.posT)));
  } catch {}
}

function inBox(lat, lon) {
  return lat > BBOX.south && lat < BBOX.north && lon > BBOX.west && lon < BBOX.east;
}

function rec(mmsi) {
  let v = vessels.get(mmsi);
  if (!v) vessels.set(mmsi, (v = { mmsi, name: '', shipType: 0, len: 0, beam: 0, posT: 0 }));
  return v;
}

function handleAis(m) {
  if (m.error) {
    ais.error = m.error;
    console.warn('[ais] error from aisstream:', m.error);
    return;
  }
  const meta = m.MetaData || {};
  const mmsi = meta.MMSI;
  if (!mmsi) return;
  ais.count++;
  ais.lastAt = Date.now();
  const type = m.MessageType;
  const body = (m.Message || {})[type] || {};
  const v = rec(mmsi);
  const metaName = (meta.ShipName || '').trim();
  if (metaName) v.name = metaName;

  if (type === 'PositionReport' || type === 'StandardClassBPositionReport' || type === 'ExtendedClassBPositionReport') {
    const lat = body.Latitude ?? meta.latitude;
    const lon = body.Longitude ?? meta.longitude;
    if (!inBox(lat, lon)) return;
    v.lat = lat;
    v.lon = lon;
    v.sog = body.Sog;
    v.cog = body.Cog;
    v.heading = body.TrueHeading;
    v.posT = Date.now();
    if (type === 'ExtendedClassBPositionReport') {
      if (body.Type) v.shipType = body.Type;
      if (body.Name) v.name = body.Name.trim();
      setDims(v, body.Dimension);
    }
  } else if (type === 'ShipStaticData') {
    if (body.Name) v.name = body.Name.trim();
    if (body.Type) v.shipType = body.Type;
    setDims(v, body.Dimension);
  } else if (type === 'StaticDataReport') {
    if (body.ReportA?.Valid && body.ReportA.Name) v.name = body.ReportA.Name.trim();
    if (body.ReportB?.Valid) {
      if (body.ReportB.ShipType) v.shipType = body.ReportB.ShipType;
      setDims(v, body.ReportB.Dimension);
    }
  }
}
function setDims(v, d) {
  if (!d) return;
  const len = (d.A || 0) + (d.B || 0);
  const beam = (d.C || 0) + (d.D || 0);
  if (len > 2 && len < 400) v.len = len;
  if (beam > 1 && beam < 60) v.beam = beam;
}

function connectAis() {
  if (PROVIDER === 'aistrail') return connectPoller(startAisTrail);
  if (PROVIDER === 'openwaters') return connectPoller(startOpenWaters);
  if (PROVIDER !== 'aisstream' || !KEY) return;
  ais.state = 'connecting';
  const ws = new WebSocket('wss://stream.aisstream.io/v0/stream');
  aisSocket = ws;
  ws.on('open', () => {
    ws.send(
      JSON.stringify({
        APIKey: KEY,
        BoundingBoxes: [[[BBOX.south, BBOX.west], [BBOX.north, BBOX.east]]],
        FilterMessageTypes: [
          'PositionReport',
          'StandardClassBPositionReport',
          'ExtendedClassBPositionReport',
          'ShipStaticData',
          'StaticDataReport',
        ],
      })
    );
    ais.state = 'live';
    ais.error = '';
    backoff = 2000;
    console.log('[ais] connected to aisstream.io, subscribed to Boka Bay');
    broadcastStatus();
  });
  ws.on('message', (data) => {
    try {
      handleAis(JSON.parse(data.toString()));
    } catch {}
  });
  ws.on('error', (e) => {
    ais.error = e.message;
    console.warn('[ais] socket error:', e.message);
  });
  ws.on('close', () => {
    ais.state = 'connecting';
    broadcastStatus();
    console.warn(`[ais] disconnected, retrying in ${backoff / 1000}s`);
    setTimeout(connectAis, backoff);
    backoff = Math.min(backoff * 2, 60000);
  });
}

// Providers we poll (AIS Trail, Open Waters) hand over a whole vessel list each time.
function connectPoller(start) {
  start(
    BBOX,
    (list) => {
      ais.count += list.length;
      ais.lastAt = Date.now();
      for (const n of list) {
        if (!inBox(n.lat, n.lon)) continue;
        const v = rec(n.mmsi);
        if (n.name) v.name = n.name;
        if (n.shipType) v.shipType = n.shipType;
        if (n.len) v.len = n.len;
        if (n.beam) v.beam = n.beam;
        // keep the newer of what we already have and what came in
        if (n.posT >= (v.posT || 0)) Object.assign(v, { lat: n.lat, lon: n.lon, sog: n.sog, cog: n.cog, heading: n.heading, posT: n.posT });
      }
      broadcast(vesselsMsg());
    },
    (st) => {
      ais.state = st.state;
      ais.msg = st.msg || '';
      ais.error = st.error || '';
      if (st.attribution) ais.attribution = st.attribution;
      broadcastStatus();
    }
  );
}

function statusMsg() {
  const fresh = [...vessels.values()].filter((v) => v.posT && Date.now() - v.posT < KEEP_MS).length;
  let msg;
  if (ais.state === 'nokey') msg = PROVIDER === 'none' ? 'Live AIS is off (AIS_PROVIDER=none), so all traffic is simulated' : 'No AISSTREAM_API_KEY in .env, so all traffic is simulated';
  else if (ais.state === 'connecting') msg = ais.msg || `Connecting to ${SOURCE_NAME}…` + (ais.error ? ` (${ais.error})` : '');
  else msg = `LIVE AIS: ${fresh} vessel${fresh === 1 ? '' : 's'} in Boka`;
  return { type: 'status', state: ais.state, msg, vessels: fresh, messages: ais.count, error: ais.error, source: SOURCE_NAME, attribution: ais.attribution, weather: weatherStatus(), time: timeSetting };
}

function vesselsMsg() {
  const now = Date.now();
  const list = [];
  for (const v of vessels.values()) {
    if (!v.posT) continue;
    if (now - v.posT > KEEP_MS) {
      vessels.delete(v.mmsi);
      continue;
    }
    list.push({
      mmsi: v.mmsi,
      name: v.name,
      lat: v.lat,
      lon: v.lon,
      sog: v.sog,
      cog: v.cog,
      heading: v.heading,
      shipType: v.shipType,
      len: v.len,
      beam: v.beam,
      age: Math.round((now - v.posT) / 1000),
    });
  }
  return { type: 'vessels', vessels: list };
}

// ---------------------------------------------------------------- weather
let weatherFrame = null; // latest wire frame, relayed as is
const wx = { state: 'connecting', msg: '', error: '' };
function weatherStatus() {
  return { state: wx.state, msg: wx.msg, error: wx.error || undefined, source: weatherFrame?.source || null, seq: weatherFrame?.seq ?? null, t: weatherFrame?.t ?? null };
}
function connectWeather() {
  startWeather(
    BBOX,
    (frame) => {
      weatherFrame = frame;
      game.setWeather(frame);
      console.log(`[weather] seq ${frame.seq} ${frame.source}: ${summarize(frame)}`);
    },
    (st) => {
      wx.state = st.state;
      wx.msg = st.msg || '';
      wx.error = st.error || '';
    }
  );
}

// ---------------------------------------------------------------- http + ws
let vite = null;
const server = http.createServer(async (req, res) => {
  const url = (req.url || '/').split('?')[0];
  if (url === '/api/coastline' && req.method === 'POST') {
    // the browser fetched the coastline itself (server couldn't reach Overpass): cache it
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 30e6) req.destroy();
    });
    req.on('end', () => {
      try {
        const c = JSON.parse(body);
        if (!Array.isArray(c.ways) || !c.ways.length || !c.ways.every((w) => Array.isArray(w) && w.every((p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite))))
          throw new Error('bad shape');
        fs.writeFileSync(path.join(CACHE, 'coastline.json'), JSON.stringify({ source: 'OpenStreetMap contributors (ODbL)', fetched: new Date().toISOString(), ways: c.ways }));
        coastPromise = Promise.resolve({ source: 'OpenStreetMap contributors (ODbL)', ways: c.ways });
        game.setWays(c.ways);
        console.log(`[coast] cached ${c.ways.length} coastline ways sent by the browser`);
        json(res, 200, { ok: true });
      } catch (e) {
        json(res, 400, { error: e.message });
      }
    });
    return;
  }
  if (url === '/api/coastline') {
    try {
      coastPromise ??= getCoastline();
      return json(res, 200, await coastPromise);
    } catch (e) {
      coastPromise = null;
      return json(res, 502, { error: String(e?.message || e) });
    }
  }
  if (url === '/api/terrain') {
    if (!demBytes) return json(res, 404, { error: 'data/boka-dem.bin missing or unreadable' });
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': demBytes.length, 'Cache-Control': 'no-cache' });
    return res.end(demBytes);
  }
  if (url === '/api/status') return json(res, 200, statusMsg());
  if (PROD || !vite) return serveStatic(url, res);
  vite.middlewares(req, res);
});

if (!PROD) {
  const { createServer } = await import('vite');
  vite = await createServer({
    root: __dirname,
    server: { middlewareMode: true, hmr: { server } },
    appType: 'spa',
  });
}

const wss = new WebSocketServer({ noServer: true });
const gameWss = new WebSocketServer({ noServer: true });
// The bay opens in the lobby; players pick the mode there. GAME_MODE only sets which one is picked first.
const game = createGame(vesselList, (process.env.GAME_MODE || '').trim().toLowerCase() || undefined, () => weatherFrame, timeSetting, dem);
server.on('upgrade', (req, socket, head) => {
  const pathName = (req.url || '').split('?')[0];
  if (pathName === '/ais') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws));
  } else if (pathName === '/game') {
    gameWss.handleUpgrade(req, socket, head, (ws) => game.addClient(ws));
  }
});
wss.on('connection', (ws) => {
  ws.send(JSON.stringify(statusMsg()));
  ws.send(JSON.stringify(vesselsMsg()));
});
function broadcast(obj) {
  const s = JSON.stringify(obj);
  for (const c of wss.clients) if (c.readyState === 1) c.send(s);
}
function broadcastStatus() {
  broadcast(statusMsg());
}
setInterval(() => {
  broadcast(vesselsMsg());
  broadcastStatus();
}, 2000);
setInterval(saveSnapshot, 60000);
// 20 Hz. Always step 50ms so the browser, which ticks the same way, stays lined up.
setInterval(() => game.tick(Date.now()), 50);
bootBay();

loadSnapshot();
connectAis();
connectWeather();
server.listen(PORT, () => {
  console.log(`\n  DOSADA running at  http://localhost:${PORT}\n`);
  console.log(`  Live vessels: ${PROVIDER === 'none' ? 'off (simulated only)' : SOURCE_NAME}`);
  console.log(`  Time of day:  ${timeSetting.mode === 'fixed' ? `fixed at ${timeSetting.hhmm} Boka time` : timeSetting.mode === 'offset' ? `real ${timeSetting.offsetMs >= 0 ? '+' : ''}${timeSetting.offsetMs / 3600000} h` : 'real'}\n`);
});

// ---------------------------------------------------------------- helpers
function vesselList() {
  const now = Date.now();
  const list = [];
  for (const v of vessels.values()) {
    if (!v.posT || v.lat == null || v.lon == null) continue;
    if (now - v.posT > KEEP_MS) continue;
    list.push({
      mmsi: v.mmsi,
      name: v.name,
      lat: v.lat,
      lon: v.lon,
      sog: v.sog,
      cog: v.cog,
      heading: v.heading,
      shipType: v.shipType,
      len: v.len,
      beam: v.beam,
      age: Math.round((now - v.posT) / 1000),
    });
  }
  return list;
}
function bootBay() {
  const pending = getCoastline()
    .then((c) => {
      game.setWays(c.ways);
      return c;
    })
    .catch((e) => {
      console.warn('[game] coastline failed, using the fallback bay:', e.message);
      game.setWays(null);
      if (coastPromise === pending) coastPromise = null;
      throw e;
    });
  coastPromise = pending;
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
function serveStatic(url, res) {
  const root = path.join(__dirname, 'dist');
  let file = path.normalize(path.join(root, url === '/' ? 'index.html' : url));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(root, 'index.html');
  if (!fs.existsSync(file)) {
    res.writeHead(500);
    return res.end('dist/ missing: run "npm run build" first, or start without --prod');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}
function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

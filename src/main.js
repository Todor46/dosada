import * as THREE from 'three';
import { Water } from 'three/addons/objects/Water.js';
import { Sky } from 'three/addons/objects/Sky.js';
import { buildWorld } from './world.js';
import { parseDem } from './sim/dem.js';
import { angleDiff, clamp, rand } from './geo.js';
import { BoatPuppets } from './boats.js';
import { Player, MAG, MAX_BOOST } from './player.js';
import { FX } from './fx.js';
import * as audio from './audio.js';
import { connectAis } from './ais.js';
import { createNet } from './net.js';
import { RemoteSurfers, RocketViews, NetViews, setSurferLabel } from './views.js';
import { makeNetWrap, makeJet, paintJet } from './models.js';
import { FLAVOUR, typeLabel } from './sim/boatdata.js';
import { STEP, stepPlayer, spawnPose, NET_COOLDOWN, SMUGGLER, PLANE, isPlane, noseDir, planeBasis, planeAero } from './sim/step.js';
import { describe } from './sim/weather.js';
import { createWeather } from './weatherfx.js';
import { createRain } from './rain.js';
import { createDayNight } from './daynight.js';
import { PLACE_LIST } from './sim/places.js';
import partyMusicUrl from '../assets/party.mp3';
import { initRules, openRules, closeRules, rulesOpen } from './rules.js';

const $ = (id) => document.getElementById(id);

// TEMP BOT — http://localhost:5173/?bot=1 holds throttle and turns on its own, so two windows
// both move without keyboard focus. Delete this block and the applyBot() call to remove it.
const BOT = new URLSearchParams(location.search).get('bot') === '1';
// Small phase offset so two ?bot=1 windows stay near each other long enough to see both boards.
const botPhase = Math.random() * 0.6;
function applyBot() {
  input.up = true;
  input.down = false;
  input.boost = false;
  input.fire = false;
  const turn = Math.sin(performance.now() * 0.00035 + botPhase);
  input.left = turn < -0.25;
  input.right = turn > 0.25;
}

// ------------------------------------------------------------------ renderer / scene
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.6;
$('app').appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.fog = new THREE.Fog(0xb7cadb, 2500, 30000);
const camera = new THREE.PerspectiveCamera(62, innerWidth / innerHeight, 0.5, 70000);

const net = createNet();
// Sun, moon and stars at sky time (server clock + TIME_OF_DAY); weatherfx moves the lights with it.
const dayNight = createDayNight({ sharedNow: () => net.sharedNow() });
// ?time=HH:MM previews a Boka local time today, in this browser only
const TIME_PARAM = new URLSearchParams(location.search).get('time');
if (TIME_PARAM) dayNight.preview(TIME_PARAM);
else dayNight.update(true);
const sun = dayNight.B.sunDir;
const sky = new Sky();
sky.scale.setScalar(60000);
const su = sky.material.uniforms;
su.turbidity.value = 5;
su.rayleigh.value = 1.4;
su.mieCoefficient.value = 0.005;
su.mieDirectionalG.value = 0.8;
su.sunPosition.value.copy(sun);
// The environment map is baked from envScene (holding the sky) by the weather, which patches the sky
// shader first and re-bakes when the cloud cover changes a lot.
const pmrem = new THREE.PMREMGenerator(renderer);
const envScene = new THREE.Scene();

const hemiLight = new THREE.HemisphereLight(0xcfe6ff, 0x3a4a2a, 0.9);
scene.add(hemiLight);
const sunLight = new THREE.DirectionalLight(0xfff1dc, 2.6);
sunLight.position.copy(sun).multiplyScalar(1000);
scene.add(sunLight);

const water = new Water(new THREE.PlaneGeometry(100000, 100000), {
  textureWidth: 512,
  textureHeight: 512,
  waterNormals: makeWaterNormals(),
  sunDirection: sun.clone().normalize(),
  sunColor: 0xfff4e0,
  waterColor: 0x0a4152,
  distortionScale: 1.6,
  fog: true,
});
water.rotation.x = -Math.PI / 2;
water.material.uniforms.size.value = 2.5;
scene.add(water);

const weather = createWeather({ scene, renderer, camera, sky, water, sunLight, hemiLight, pmrem, envScene, sharedNow: () => net.sharedNow(), audio, dayNight });
const rain = createRain(scene);
// ?weather=storm|rain|fog|bura|clear previews a preset locally (wind physics stays on the server's frames)
const WX_PARAM = new URLSearchParams(location.search).get('weather');
if (WX_PARAM) weather.force(WX_PARAM);

const fx = new FX(scene);
fx.setPixelHeight(renderer.domElement.height);

addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  fx.setPixelHeight(renderer.domElement.height);
});

// ------------------------------------------------------------------ state
let world, boats, player, remotes, rocketViews, netViews, playerWrap;
const state = { mode: 'loading', score: 0, combo: 0, comboT: 0, heat: 0, heatT: 0, kills: 0, goals: 0, netCool: 0, crashed: false, best: Number(localStorage.getItem('dosada-best') || 0) };
const input = { up: false, down: false, left: false, right: false, boost: false, fire: false, net: false, act: false, rudderL: false, rudderR: false, pitchUp: false, pitchDown: false };
// The server's game mode and its current goal, from the latest snapshot.
let gameMode = null;
let lastSpawnN = null; // the server bumps spawnN when it respawns us (Smuggler Run does it on its own)
let deadNoted = false;
let beacon = null; // Kotor port marker for Smuggler Run
const isSmuggler = () => gameMode?.id === 'smuggler';
let feedStatus = { state: 'connecting', msg: 'Connecting to AIS relay…' };
const history = [];
let seq = 0;
let physAcc = 0;
let nextShot = 0;
let justFired = false;
let acceptTick = 0;
let overGen = 0;
const deadRockets = new Set();

// Latest lobby state from the server: phase ('lobby' | 'playing'), picked mode, who's named.
let lobby = null;
net.on('welcome', (m) => {
  // After a reconnect, put our name back so we're in the lobby (or the game) again.
  if (myName) net.send({ type: 'play', name: myName });
  dayNight.setSetting(m.time);
  chatLog.innerHTML = '';
  for (const c of m.chat || []) addChat(c);
});
net.on('lobby', (m) => onLobby(m));
net.on('chat', (m) => addChat(m));
net.on('snap', (snap) => reconcile(snap));
net.on('event', (ev) => onGameEvent(ev));
net.on('weather', (f) => {
  weather.setFrame(f);
  renderFeed();
});
net.on('full', (m) => {
  $('loading').classList.remove('hidden');
  $('start').classList.add('hidden');
  $('loadtxt').textContent = m.msg || 'The bay is full (8 surfers).';
});

// ------------------------------------------------------------------ boot
try {
  const saved = sessionStorage.getItem('dosada-name');
  if (saved && !BOT) $('pname').value = saved;
} catch {}
$('pname').addEventListener('input', () => $('pname').classList.remove('bad'));
$('pname').addEventListener('keydown', (e) => {
  if (e.code === 'Enter' || e.code === 'NumpadEnter') start();
});

(async function boot() {
  // real heights in parallel with the coastline; any failure just means synthetic hills
  const demPromise = fetch('/api/terrain')
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .then(parseDem)
    .catch((e) => {
      console.warn('terrain heights unavailable, using synthetic hills:', e.message);
      return null;
    });
  let coast = null;
  try {
    const r = await fetch('/api/coastline');
    if (r.ok) coast = await r.json();
    else console.warn('server could not get the coastline:', await r.text());
  } catch (e) {
    console.warn('coastline fetch failed', e);
  }
  if (!coast?.ways?.length) coast = await coastlineFromBrowser();
  $('loadtxt').textContent = 'Raising the mountains of Boka…';
  await new Promise((r) => setTimeout(r, 30));
  world = buildWorld(coast?.ways, await demPromise);
  scene.add(world.terrain, world.houses);

  boats = new BoatPuppets(scene, fx);
  remotes = new RemoteSurfers(scene);
  rocketViews = new RocketViews(scene, fx);
  netViews = new NetViews(scene);
  player = new Player(scene);
  playerWrap = makeNetWrap();
  player.group.add(playerWrap);
  respawnPlayer();

  $('loading').classList.add('hidden');
  $('start').classList.remove('hidden');
  state.mode = 'menu';
  renderStart();
  if (!BOT) $('pname').focus();
  if (world.source === 'fallback') msg('⚠ Could not download the real coastline, so this is a rough sketch of the bay. Restart the server when you are online.', 'warn', 9000);
  net.connect();
  if (BOT) {
    if (!readName()) $('pname').value = 'Bot ' + ((Math.random() * 90) | 0);
    msg('Bot is holding the throttle. Close this and open the page without ?bot=1 to drive yourself.', '', 6000);
    setTimeout(() => {
      if (state.mode === 'menu') start();
    }, 400);
  }
  window.__dosada = { world, boats, player, state, scene, camera, fx, net, weather, rain, dayNight };
})();

// AIS is status-only now. The server applies vessel positions to the shared bay.
connectAis(
  () => {},
  (s) => {
    feedStatus = s;
    renderFeed();
  }
);

async function coastlineFromBrowser() {
  $('loadtxt').textContent = 'Server could not reach OpenStreetMap, so I am trying from the browser…';
  const q = '[out:json][timeout:90];way["natural"="coastline"](42.28,18.38,42.62,18.9);out geom;';
  for (const url of ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter', 'https://overpass.private.coffee/api/interpreter']) {
    try {
      const r = await fetch(url + '?data=' + encodeURIComponent(q));
      if (!r.ok) throw new Error(url + ' HTTP ' + r.status);
      const j = await r.json();
      const ways = j.elements.filter((e) => e.type === 'way' && e.geometry).map((e) => e.geometry.map((g) => [+g.lon.toFixed(5), +g.lat.toFixed(5)]));
      if (!ways.length) throw new Error('empty');
      const coast = { source: 'OpenStreetMap contributors (ODbL)', fetched: new Date().toISOString(), ways };
      fetch('/api/coastline', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(coast) }).catch(() => {});
      return coast;
    } catch (e) {
      console.warn('browser coastline fetch failed:', e.message);
    }
  }
  return null;
}

function respawnPlayer() {
  const s = spawnPose(world, 0);
  player.setCraft(gameMode?.id === 'dogfight' ? 'plane' : 'paddle');
  player.reset(s.x, s.z, s.h);
  const py = isPlane(player) ? player.alt : 8;
  camPos.set(s.x, py, s.z + 20);
  look.yaw = 0;
  look.pitch = 0.15;
}

let myName = '';
let playerTag = null;
function readName() {
  return ($('pname').value || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 16);
}
// The name button: joins the lobby, or the running game if one is on.
function start() {
  const name = readName();
  if (!name) {
    $('pname').classList.add('bad');
    $('pname').focus();
    return;
  }
  $('pname').classList.remove('bad');
  myName = name;
  try {
    sessionStorage.setItem('dosada-name', name);
  } catch {}
  audio.initAudio();
  net.send({ type: 'play', name });
  if (lobby?.phase === 'playing') enterPlay();
  else {
    joinedLobby = true;
    renderStart();
  }
}

const modeName = (id) => lobby?.modes?.find((m) => m.id === id)?.name || id;

function airSelected() {
  const id = lobby?.phase === 'playing' ? lobby.running : lobby?.mode;
  return id === 'dogfight';
}
function renderCraft() {
  const air = airSelected();
  $('paddlekeys').classList.toggle('hidden', air);
  $('planekeys').classList.toggle('hidden', !air);
}

// On the water: either we pressed join mid-game, or someone started the game from the lobby.
function enterPlay() {
  $('start').classList.add('hidden');
  $('over').classList.add('hidden');
  $('menu').classList.add('hidden');
  $('menubtn').classList.remove('hidden');
  document.body.classList.remove('inmenu');
  $('cross').style.display = 'block';
  state.mode = 'play';
  menuOpen = false;
  lockMouse();
  $('mousehint').classList.toggle('hidden', mouseLocked());
  const id = lobby?.running || gameMode?.id;
  if (id === 'dogfight') msg('✈ DOG FIGHT: Galeb G-4, red versus blue. Land explodes. Water ditches you onto a board after 3 s. No friendly fire.', 'big', 7000);
  else if (id === 'smuggler') msg('📦 SMUGGLER RUN: one player smuggles into Kotor, everyone else is police.', 'big', 6000);
  else if (id === 'bounty') msg('🎯 BOUNTY: sink the target boat before anyone else. <kbd>F</kbd> throws a net at rivals.', 'big', 6000);
  else msg('Disrupt the traffic. The bazooka only reaches ~150 m, so get close.', 'big', 5000);
}

// Someone stopped the game: off the water and into the lobby, with a clean slate.
function backToLobby() {
  overGen++;
  state.mode = 'menu';
  menuOpen = false;
  joinedLobby = true;
  Object.assign(state, { score: 0, combo: 0, comboT: 0, heat: 0, heatT: 0, kills: 0, goals: 0, netCool: 0, crashed: false, downed: false });
  history.length = 0;
  deadNoted = false;
  player.alive = true;
  player.health = 100;
  player.ammo = MAG;
  player.reload = 0;
  player.role = '';
  player.disguise = null;
  Object.keys(input).forEach((k) => (input[k] = false));
  document.exitPointerLock?.();
  for (const id of ['over', 'menu', 'mousehint', 'menubtn', 'acthint']) $(id).classList.add('hidden');
  toggleBigMap(false);
  $('cross').style.display = 'none';
  $('start').classList.remove('hidden');
  renderStart();
}

let joinedLobby = false;
function onLobby(m) {
  const prev = lobby;
  lobby = m;
  const meIn = m.players.some((p) => p.id === net.id);
  if (m.phase === 'playing' && prev?.phase !== 'playing' && state.mode === 'menu' && meIn && joinedLobby && player) enterPlay();
  else if (m.phase === 'lobby' && (state.mode === 'play' || state.mode === 'over')) backToLobby();
  renderStart();
  if (menuOpen) renderMenu();
}

function renderStart() {
  if (state.mode !== 'menu') return;
  document.body.classList.add('inmenu');
  const inLobby = lobby?.phase === 'lobby' && joinedLobby && lobby.players.some((p) => p.id === net.id);
  $('namestep').classList.toggle('hidden', inLobby);
  $('lobby').classList.toggle('hidden', !inLobby);
  renderCraft();
  if (!lobby) return;
  if (!inLobby) {
    const n = lobby.players.length;
    if (lobby.phase === 'playing') {
      $('gobtn').textContent = 'JOIN GAME';
      $('namehint').textContent = `${modeName(lobby.running)} is on with ${n} player${n === 1 ? '' : 's'}. You'll head straight in.`;
    } else {
      $('gobtn').textContent = 'JOIN LOBBY';
      $('namehint').textContent = n ? `${n} in the lobby: ${lobby.players.map((p) => p.name).join(', ')}` : 'Shown above your board, with your health.';
    }
    return;
  }
  $('lobbycount').textContent = `· ${lobby.players.length}/${lobby.max}`;
  $('lobbyplayers').innerHTML = lobby.players.map((p) => `<span class="${p.id === net.id ? 'me' : ''}">${esc(p.name)}</span>`).join('');
  $('modes').innerHTML = lobby.modes
    .map((m) => `<button class="modebtn${m.id === lobby.mode ? ' sel' : ''}" data-mode="${esc(m.id)}"><b>${esc(m.name)}</b><small>${esc(m.desc)}</small></button>`)
    .join('');
  $('startbtn').textContent = `START ${modeName(lobby.mode).toUpperCase()}`;
}
$('modes').addEventListener('click', (e) => {
  const b = e.target.closest('.modebtn');
  if (b) net.send({ type: 'mode', mode: b.dataset.mode });
});
$('startbtn').onclick = () => {
  audio.initAudio();
  net.send({ type: 'start' });
};

// ------------------------------------------------------------------ in-game menu
let menuOpen = false;
function renderMenu() {
  $('sdbtn').classList.toggle('hidden', !canSelfDestruct());
  const n = lobby?.players.filter((p) => p.inGame).length || 0;
  $('menumode').textContent = `${modeName(lobby?.running || gameMode?.id)} · ${n} on the water. The game keeps running while this is open.`;
}
function openMenu() {
  if (state.mode !== 'play' && state.mode !== 'over') return;
  menuOpen = true;
  Object.keys(input).forEach((k) => (input[k] = false));
  document.exitPointerLock?.();
  renderMenu();
  $('menu').classList.remove('hidden');
}
function closeMenu() {
  menuOpen = false;
  $('menu').classList.add('hidden');
  if (state.mode === 'play') lockMouse();
}
$('menubtn').onclick = openMenu;
$('resumebtn').onclick = closeMenu;

// Rules screen (H): opens on the mode being played, or in the lobby on the mode picked there.
initRules({
  onOpen() {
    Object.keys(input).forEach((k) => (input[k] = false));
    document.exitPointerLock?.();
  },
  onClose() {
    if (state.mode === 'play' && !menuOpen) lockMouse();
  },
});
const showRules = () => openRules(state.mode === 'menu' ? lobby?.mode : lobby?.running || gameMode?.id);
$('lobbyrulesbtn').onclick = showRules;
$('menurulesbtn').onclick = showRules;
$('stopbtn').onclick = () => net.send({ type: 'stop' });

// Smuggler Run police can blow up their own surf (K) to come back at a police post, e.g. when the
// smuggler is far away or they're stuck. The server decides; it respawns them like any other death.
let selfDestructAt = -1e9;
const canSelfDestruct = () => isSmuggler() && gameMode.phase === 'live' && player.role === 'police' && player.alive && state.mode === 'play';
function selfDestruct() {
  if (!canSelfDestruct()) return;
  selfDestructAt = performance.now();
  net.send({ type: 'selfdestruct' });
  if (menuOpen) closeMenu();
}
$('sdbtn').onclick = selfDestruct;

// Smuggler Run: hand the goods out at the party (G). The server checks range and cooldown.
function dealDrugs() {
  if (!isSmuggler() || gameMode.phase !== 'live' || player.role !== 'smuggler' || !player.alive || state.mode !== 'play') return;
  net.send({ type: 'deal' });
}

function restart() {
  acceptTick = (net.latest?.tick || 0) + 1;
  overGen++;
  net.send({ type: 'respawn', seq });
  history.length = 0;
  Object.assign(state, { score: 0, combo: 0, comboT: 0, heat: 0, heatT: 0, kills: 0, crashed: false, downed: false });
  player.alive = true;
  player.health = 100;
  player.ammo = MAG;
  player.reload = 0;
  respawnPlayer();
  start();
}
$('gobtn').onclick = start;
$('againbtn').onclick = restart;

// ------------------------------------------------------------------ input
const KEYMAP = { KeyW: 'up', ArrowUp: 'up', KeyS: 'down', ArrowDown: 'down', KeyA: 'left', ArrowLeft: 'left', KeyD: 'right', ArrowRight: 'right', ShiftLeft: 'boost', ShiftRight: 'boost', Space: 'fire', KeyF: 'net', KeyE: 'act' };
const PLANE_KEY = { KeyQ: 'rudderL', KeyE: 'rudderR', ArrowUp: 'pitchDown', ArrowDown: 'pitchUp' };
const flying = () => isPlane(player);
const typing = () => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName);
addEventListener('keydown', (e) => {
  // Text fields handle their own keys; WASD in the chat or name box mustn't steer.
  if (typing()) return;
  const enter = e.code === 'Enter' || e.code === 'NumpadEnter';
  if (enter) {
    e.preventDefault();
    if (state.mode === 'menu' && !$('namestep').classList.contains('hidden')) start();
    else openChat();
    return;
  }
  if (e.code === 'KeyH' && state.mode !== 'loading') {
    if (rulesOpen()) closeRules();
    else showRules();
    return;
  }
  if (e.code === 'Escape') {
    if (rulesOpen()) closeRules();
    else if (bigMapOpen) toggleBigMap(false);
    else if (menuOpen) closeMenu();
    else openMenu();
    return;
  }
  if (menuOpen || rulesOpen()) return;
  if (flying() && PLANE_KEY[e.code]) {
    input[PLANE_KEY[e.code]] = true;
    e.preventDefault();
    return;
  }
  if (KEYMAP[e.code]) {
    // Boost: a quick tap of Shift toggles it; holding Shift boosts only while held.
    if (KEYMAP[e.code] === 'boost') {
      if (!e.repeat) {
        boostTap = { at: performance.now(), was: input.boost };
        input.boost = true;
      }
    } else input[KEYMAP[e.code]] = true;
    e.preventDefault();
  }
  if (e.code === 'KeyR' && state.mode === 'over') restart();
  if (e.code === 'KeyM') toggleBigMap();
  if (e.code === 'KeyN') msg(audio.toggleMute() ? '🔇 Muted' : '🔊 Sound on');
  if (e.code === 'KeyK') selfDestruct();
  if (e.code === 'KeyG') dealDrugs();
  if (e.code === 'KeyC') look.yaw = 0;
});
addEventListener('keyup', (e) => {
  if (PLANE_KEY[e.code]) {
    input[PLANE_KEY[e.code]] = false;
    // Up/down arrows pitch the jet. They must not also release the throttle.
    if (flying() && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) return;
  }
  if (KEYMAP[e.code] === 'boost') {
    if (boostTap) input.boost = performance.now() - boostTap.at < BOOST_TAP_MS ? !boostTap.was : false;
    boostTap = null;
  } else if (KEYMAP[e.code]) input[KEYMAP[e.code]] = false;
});
const BOOST_TAP_MS = 250;
let boostTap = null;

// ------------------------------------------------------------------ chat
const chatLog = $('chatlog');
const chatIn = $('chatin');
function openChat() {
  Object.keys(input).forEach((k) => (input[k] = false));
  chatIn.focus();
}
chatIn.addEventListener('focus', () => Object.keys(input).forEach((k) => (input[k] = false)));
chatIn.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.code === 'Enter' || e.code === 'NumpadEnter') {
    const text = chatIn.value.trim();
    if (text) net.send({ type: 'chat', text });
    chatIn.value = '';
    chatIn.blur();
    if (state.mode === 'play' && !menuOpen) lockMouse();
  } else if (e.code === 'Escape') {
    chatIn.value = '';
    chatIn.blur();
  }
});
function addChat(m) {
  const d = document.createElement('div');
  if (m.system) {
    d.className = 'sys';
    d.textContent = m.text;
  } else {
    d.className = m.from === net.id ? 'mine' : '';
    d.innerHTML = `<b>${esc(m.name)}</b> ${esc(m.text)}`;
  }
  d.dataset.t = String(performance.now());
  chatLog.appendChild(d);
  while (chatLog.children.length > 50) chatLog.firstChild.remove();
  chatLog.scrollTop = chatLog.scrollHeight;
}
// While you're out on the water, chat lines fade after a while unless you're typing.
setInterval(() => {
  const quiet = state.mode === 'play' && !menuOpen && document.activeElement !== chatIn;
  $('chat').classList.toggle('quiet', quiet);
  const now = performance.now();
  for (const d of chatLog.children) d.classList.toggle('old', now - Number(d.dataset.t) > 12000);
}, 500);
const look = { yaw: 0, pitch: 0.15, idle: 0, drag: false };
const canvas = renderer.domElement;
const mouseLocked = () => document.pointerLockElement === canvas;
function lockMouse() {
  try {
    canvas.requestPointerLock()?.catch?.(() => {});
  } catch {}
}
document.addEventListener('pointerlockchange', () => $('mousehint').classList.toggle('hidden', mouseLocked() || state.mode !== 'play' || menuOpen));
addEventListener('mousedown', (e) => {
  // Clicks on the chat, the menu button or an overlay aren't shots.
  if (state.mode !== 'play' || menuOpen || e.target !== canvas) return;
  if (document.activeElement === chatIn) chatIn.blur();
  if (e.button === 2) look.drag = true;
  if (e.button === 0) {
    if (!mouseLocked() && e.target === canvas) lockMouse();
    else {
      // Police have no bazooka: the click throws the net instead.
      clickAction = player.role === 'police' ? 'net' : 'fire';
      input[clickAction] = true;
    }
  }
});
let clickAction = null;
addEventListener('mouseup', (e) => {
  if (e.button === 0 && clickAction) {
    input[clickAction] = false;
    clickAction = null;
  }
  if (e.button === 2) look.drag = false;
});
addEventListener('contextmenu', (e) => e.preventDefault());
addEventListener('mousemove', (e) => {
  if (state.mode !== 'play' || !(mouseLocked() || look.drag)) return;
  look.yaw = angleDiff(look.yaw + e.movementX * 0.0026, 0);
  const aa = gameMode?.id === 'dogfight' && !isPlane(player);
  look.pitch = clamp(look.pitch + e.movementY * 0.002, aa ? -1.15 : -0.22, aa ? 0.45 : 0.95);
  look.idle = 0;
});
function updateLook(dt) {
  look.idle += dt;
  const aa = gameMode?.id === 'dogfight' && !isPlane(player);
  if (look.idle > 1.4 && Math.abs(player.speed) > 6) {
    const k = 1 - Math.exp(-dt * (1.5 + Math.abs(player.speed) / 40));
    look.yaw -= look.yaw * k;
    if (!aa) look.pitch += (0.15 - look.pitch) * k;
  }
  player.aimYaw = look.yaw;
  if (isPlane(player)) {
    const h = renderer.domElement.clientHeight || innerHeight || 800;
    const fov = (camera.fov * Math.PI) / 180;
    player.aimPitch = Math.atan((30 / (h / 2)) * Math.tan(fov / 2));
  } else if (aa) player.aimPitch = clamp(-look.pitch, -0.4, 1.15);
  else player.aimPitch = 0;
}
const aimDir = () => noseDir(player);
addEventListener('blur', () => {
  if (!BOT) Object.keys(input).forEach((k) => (input[k] = false));
});

// ------------------------------------------------------------------ net + weapons
function reconcile(snap) {
  if (!player || !world) return;
  if (snap.mode) gameMode = snap.mode;
  if ((snap.tick || 0) < acceptTick) return;
  const me = (snap.players || []).find((p) => p.id === net.id);
  if (!me) return;
  state.score = me.score || 0;
  state.heat = me.heat || 0;
  state.combo = me.combo || 0;
  state.comboT = me.comboT || 0;
  state.kills = me.kills || 0;
  state.goals = me.goals || 0;
  state.netCool = me.netCool || 0;
  player.role = me.role || '';
  player.disguise = me.disguise || null;
  if ((me.team || '') !== player.team) player.setTeam(me.team || '');
  if ((me.craft || 'paddle') !== player.craft) player.setCraft(me.craft || 'paddle');
  if (me.spawnN != null && me.spawnN !== lastSpawnN) {
    // Placed again by the server: drop predictions made from the old spot.
    if (lastSpawnN !== null) {
      history.length = 0;
      deadNoted = false;
      camPos.set(me.x, 8, me.z + 20);
    }
    lastSpawnN = me.spawnN;
  }
  player.health = me.hp;
  player.ammo = me.ammo;
  player.reload = me.reload || 0;
  player.cool = me.cool || 0;
  player.alive = !!me.alive;
  if (me.hurtT != null) player.hurtT = me.hurtT;
  while (history.length && history[0].seq <= snap.ack) history.shift();
  if (!history.length) {
    copyMotion(player, me);
    return;
  }
  const sim = motionFrom(me);
  for (const inp of history) stepPlayer(sim, STEP, inp, world, weather.env);
  // Only the server knows when a net lands, so always take its slow timer (and the refuels).
  player.netT = sim.netT;
  player.fuel = sim.fuel;
  player.ditchT = sim.ditchT || 0;
  player.ditchHold = sim.ditchHold || 0;
  player.ditchX = sim.ditchX || 0;
  player.ditchZ = sim.ditchZ || 0;
  player.ditchH = sim.ditchH || 0;
  player.plunge = sim.plunge || 0;
  const err = Math.hypot(sim.x - player.x, sim.z - player.z, (sim.alt || 0) - (player.alt || 0));
  const herr = Math.abs(angleDiff(sim.h, player.h));
  const perr = isPlane(player) ? 0 : Math.abs((sim.pitch || 0) - (player.pitch || 0)) + Math.abs((sim.roll || 0) - (player.roll || 0));
  const qa = planeBasis(sim).nose;
  const qb = planeBasis(player).nose;
  const qerr = isPlane(player) ? 1 - (qa.x * qb.x + qa.y * qb.y + qa.z * qb.z) : 0;
  if (err > 1 || herr > 0.35 || perr > 0.25 || qerr > 0.02) copyMotion(player, sim);
}
function copyMotion(p, s) {
  p.x = s.x;
  p.z = s.z;
  p.h = s.h;
  p.speed = s.speed || 0;
  p.lean = s.lean || 0;
  p.kx = s.kx || 0;
  p.kz = s.kz || 0;
  p.netT = s.netT || 0;
  p.fuel = s.fuel ?? 1;
  p.alt = s.alt || 0;
  p.pitch = s.pitch || 0;
  p.roll = s.roll || 0;
  p.qx = s.qx || 0;
  p.qy = s.qy || 0;
  p.qz = s.qz || 0;
  p.qw = s.qw == null ? 1 : s.qw;
  p.rollV = s.rollV || 0;
  p.yawV = s.yawV || 0;
  p.turnV = s.turnV || 0;
  p.pitchV = s.pitchV || 0;
  p.fallV = s.fallV || 0;
  p.ditchT = s.ditchT || 0;
  p.ditchHold = s.ditchHold || 0;
  p.ditchX = s.ditchX || 0;
  p.ditchZ = s.ditchZ || 0;
  p.ditchH = s.ditchH || 0;
  p.plunge = s.plunge || 0;
}
function motionFrom(me) {
  return {
    x: me.x,
    z: me.z,
    h: me.h,
    y: 0,
    speed: me.speed || 0,
    kx: me.kx || 0,
    kz: me.kz || 0,
    health: me.hp,
    ammo: me.ammo,
    reload: me.reload || 0,
    cool: me.cool || 0,
    lean: me.lean || 0,
    hurtT: me.hurtT ?? 1,
    alive: !!me.alive,
    aimYaw: me.aimYaw || 0,
    boosting: false,
    netT: me.netT || 0,
    role: me.role || '',
    fuel: me.fuel ?? 1,
    disguise: me.disguise || null,
    craft: me.craft || 'paddle',
    alt: me.alt || 0,
    pitch: me.pitch || 0,
    roll: me.roll || 0,
    qx: me.qx || 0,
    qy: me.qy || 0,
    qz: me.qz || 0,
    qw: me.qw == null ? 1 : me.qw,
    rollV: me.rollV || 0,
    yawV: me.yawV || 0,
    turnV: me.turnV || 0,
    pitchV: me.pitchV || 0,
    fallV: me.fallV || 0,
    ditchT: me.ditchT || 0,
    ditchHold: me.ditchHold || 0,
    ditchX: me.ditchX || 0,
    ditchZ: me.ditchZ || 0,
    ditchH: me.ditchH || 0,
    plunge: me.plunge || 0,
    playing: true,
  };
}

const wreckViews = new Map();
function updateWrecks() {
  const list = gameMode?.id === 'dogfight' ? gameMode.wrecks || [] : [];
  const seen = new Set();
  for (const w of list) {
    if (!w?.id) continue;
    seen.add(w.id);
    let v = wreckViews.get(w.id);
    if (!v) {
      v = makeJet();
      if (v.flame) v.flame.visible = false;
      paintJet(v.group, w.team);
      scene.add(v.group);
      wreckViews.set(w.id, v);
    }
    v.group.position.set(w.x, w.y ?? PLANE.ditchAlt, w.z);
    v.group.quaternion.set(w.qx || 0, w.qy || 0, w.qz || 0, w.qw == null ? 1 : w.qw);
  }
  for (const [id, v] of wreckViews) {
    if (seen.has(id)) continue;
    scene.remove(v.group);
    wreckViews.delete(id);
  }
}

const tmpV = new THREE.Vector3();
function muzzleFx() {
  const m = player.muzzle(tmpV.set(0, 0, 0));
  const f = aimDir();
  fx.shake = Math.min(1.5, fx.shake + 0.25);
  for (let i = 0; i < 10; i++) fx.smoke.spawn(m.x, m.y, m.z, -f.x * rand(4, 12) + rand(-2, 2), rand(0, 2), -f.z * rand(4, 12) + rand(-2, 2), 0.8, 0.8, 0.8, rand(0.8, 1.6), rand(0.6, 1.2), { grow: 3, drag: 2, alpha: 0.6 });
  audio.launch();
}

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const goalText = (g) => `${esc(g.name)} (${esc(g.label || typeLabel(g.kind))}) ${esc(g.place)}`;

function onGoalEvent(ev) {
  if (ev.reason === 'won') {
    if (ev.by === net.id) {
      msg(`🏆 TARGET DOWN! You got ${esc(ev.done.name)}. Goal points: ${ev.goals}`, 'big goal', 5000);
      audio.boom(0.6, 40);
    } else msg(`🏆 ${esc(ev.byName)} sank the target ${esc(ev.done.name)}`, 'goal', 5000);
  } else if (ev.reason === 'lost') msg(`${esc(ev.done.name)} slipped away. New target picked.`, 'warn', 3500);
  if (ev.next) msg(`🎯 New target: ${goalText(ev.next)}`, 'goal', 6000);
}

function onNetEvent(ev) {
  const camD = Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z);
  if (ev.kind === 'netfire') {
    if (camD < 400) audio.splash();
  } else if (ev.kind === 'nethit') {
    fx.splash(ev.x, ev.z, 0.7);
    if (ev.target === net.id) {
      msg(`🕸 Netted by ${esc(ev.byName)}! Slowed for a few seconds.`, 'warn', 3000);
      fx.shake += 0.5;
      audio.splash();
    } else if (ev.by === net.id) msg(`🕸 You netted ${esc(ev.targetName)}!`, 'big', 2500);
  } else if (ev.kind === 'netmiss') {
    fx.splash(ev.x, ev.z, 0.4);
    if (ev.by === net.id) msg('Net missed.', 'warn', 1500);
  }
}

// `e` escapes names: HTML for messages, plain String for textContent.
function resultText(r, e = esc) {
  if (!r) return '';
  const who = e(r.smugglerName);
  switch (r.reason) {
    case 'port':
      return `📦 ${who} reached Kotor port. Smuggler wins!`;
    case 'civilian':
      return `🚢 ${e(r.byName)} sank a civilian boat. Smuggler wins!`;
    case 'busted':
      return `🚔 ${who} was busted. Police win!`;
    case 'overdose':
      return `💊 Someone overdosed at the party ${who} supplied. Smuggler wins!`;
    case 'time':
      return "⏱ Time's up, the cargo never arrived. Police win!";
    default:
      return `${who} left the bay. No winner this round.`;
  }
}

function onSmugglerEvent(ev) {
  const mine = ev.by === net.id,
    atMe = ev.target === net.id;
  switch (ev.kind) {
    case 'round':
      if (ev.phase === 'start') {
        if (ev.smuggler === net.id) msg('📦 YOU ARE THE SMUGGLER. Get to Kotor port. <kbd>E</kbd> next to a boat steals it: disguise + full tank. <kbd>G</kbd> at the boat party sells drugs: if the police can\u2019t break it up within a minute, you win.', 'big goal', 8000);
        else msg(`🚔 You're police. ${esc(ev.smugglerName)} is smuggling into Kotor. Net him (<kbd>Click</kbd> or <kbd>F</kbd>), then ram. Don't sink civilians! If he deals at the boat party, get there fast.`, 'big', 8000);
      } else if (ev.phase === 'end') msg(resultText(ev), 'big goal', 7000);
      else msg('Waiting for a second player to start Smuggler Run…', 'warn', 5000);
      break;
    case 'steal':
      msg(`🥷 Disguised as ${esc(ev.name)}. The tank fills while you're aboard: ${ev.refuel || 5} s for a full one. <kbd>E</kbd> to bail out.`, 'big', 4000);
      break;
    case 'refuel':
      msg('⛽ Tank full. Bail out (<kbd>E</kbd>) whenever you like.', 'live', 3000);
      break;
    case 'party': {
      const smug = player.role === 'smuggler';
      if (ev.what === 'start') msg(smug ? `🎉 A boat party started ${esc(ev.place)}. Sell them something (<kbd>G</kbd>) and the police have a minute to shut it down.` : `🎉 A boat party started ${esc(ev.place)}. Keep an eye on it.`, '', 5000);
      else if (ev.what === 'dosed') {
        if (mine) msg(`💊 Delivered. Someone overdoses in ${ev.time} s unless the police break it up.`, 'big goal', 4500);
        else msg(`💊 The smuggler dealt at the party ${esc(ev.place)}! Get there within ${ev.time} s or someone overdoses.`, 'big goal', 6000);
      } else if (ev.what === 'raided') {
        if (mine) msg('🚔 You broke up the party. Nobody overdoses tonight.', 'big', 3500);
        else msg(`🚔 ${esc(ev.byName)} broke up the party ${esc(ev.place)}.`, smug ? 'warn' : 'goal', 3500);
      } else if (ev.what === 'sunk') msg('🎉 The party boats are gone. Another party will start somewhere.', 'warn', 3500);
      break;
    }
    case 'nodeal': {
      const why = { far: 'Get right up to the party to deal.', cool: `Nothing left to sell. Restocked in ${ev.cool} s.`, dosed: 'They already have plenty.', noparty: 'No party on right now.' };
      msg(why[ev.why] || 'Can’t deal here.', 'warn', 1800);
      break;
    }
    case 'bail':
      msg(ev.refueled ? 'Back on the jet surf with a full tank.' : `⚠ Bailed out early: tank at ${ev.fuel ?? 0}%.`, ev.refueled ? '' : 'warn', 2500);
      break;
    case 'nosteal':
      msg('No boat close enough. Get right alongside one.', 'warn', 1800);
      break;
    case 'exposed':
      if (player.role === 'smuggler') msg('⚠ Cover blown! The police can see you for 10 s.', 'warn', 3000);
      else msg(`🚨 Smuggler spotted (${esc(ev.why)})!`, 'goal', 3000);
      break;
    case 'bust':
      fx.splash(ev.x, ev.z, 0.8);
      if (atMe) {
        msg(`💥 Rammed by ${esc(ev.byName)}${ev.netted ? ' while netted' : ''}! HP ${ev.hp}`, 'warn', 2500);
        fx.shake += 0.8;
      } else if (mine) msg(`💥 Rammed the smuggler${ev.netted ? ' (netted: heavy damage)' : ''}!`, 'big', 2500);
      audio.boom(0.4, Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z));
      break;
    case 'civram':
      if (mine) msg(`⚠ You rammed a civilian boat (${esc(ev.name)})! Sink one and the police lose.`, 'warn', 3500);
      break;
    case 'selfdestruct': {
      const d = Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z);
      fx.explosion(ev.x, 1, ev.z, 0.9, d);
      audio.boom(0.7, d);
      if (atMe) msg('💣 Self-destructed. Back on patrol in 3 s.', 'warn', 3000);
      break;
    }
    case 'phit':
      if (atMe) msg(`🚀 Hit by the smuggler's bazooka!${ev.dead ? ' Back on patrol in 3 s.' : ''}`, 'warn', 2500);
      else if (mine) msg(`🚀 Hit ${esc(ev.targetName)}${ev.dead ? ', down!' : ''}`, 'big', 2000);
      break;
  }
}

function onDogfightHit(ev) {
  const d = Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z);
  const mine = ev.by === net.id;
  const atMe = ev.target === net.id;
  if (ev.dead) {
    fx.explosion(ev.x, ev.y || 4, ev.z, ev.craft === 'plane' ? 1.3 : 0.7, d);
    audio.boom(0.8, d);
  }
  if (atMe) {
    if (ev.plunge) msg('💥 Galeb hit. Nose down — ditch in the water, then you\'re on the board.', 'big', 3500);
    else if (ev.dead) msg(ev.craft === 'plane' ? '💥 Shot down. Back with your flight.' : '💥 A jet got you. Back with your flight.', 'big', 3000);
    else msg(`💥 Hit! HP ${ev.hp}`, 'warn', 2000);
    fx.shake += 0.7;
  } else if (mine) msg(ev.plunge || ev.dead ? `✈ Shot down ${esc(ev.targetName)}` : `✈ Hit ${esc(ev.targetName)} · HP ${ev.hp}`, 'big', 2000);
}

function onGameEvent(ev) {
  if (!fx) return;
  if (ev.kind === 'phit' && gameMode?.id === 'dogfight') return onDogfightHit(ev);
  if (ev.kind === 'dfkill') {
    const line = `RED ${ev.red} — BLUE ${ev.blue}`;
    if (ev.winner) msg(`${ev.winner === 'red' ? '🔴 RED' : '🔵 BLUE'} WINS · ${line}`, 'big goal', 9000);
    else if (ev.by === net.id) msg(`Kill · ${line}`, 'big', 2200);
    return;
  }
  if (ev.kind === 'teamspawn' && ev.by === net.id) {
    const why = ev.why === 'land' ? 'Into the ground.' : ev.why === 'boat' ? 'You flew into a ship.' : 'Back in a Galeb.';
    msg(`💥 ${why} Spawned with your flight.`, 'big', 3000);
    fx.explosion(ev.x, 2, ev.z, 1.2, Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z));
    audio.boom(0.8, Math.hypot(camera.position.x - ev.x, camera.position.z - ev.z));
    return;
  }
  if (['round', 'steal', 'bail', 'refuel', 'nosteal', 'exposed', 'bust', 'civram', 'phit', 'selfdestruct', 'party', 'nodeal'].includes(ev.kind)) return onSmugglerEvent(ev);
  if (ev.kind === 'goal') return onGoalEvent(ev);
  if (ev.kind === 'netfire' || ev.kind === 'nethit' || ev.kind === 'netmiss') return onNetEvent(ev);
  const camD = (x, z) => Math.hypot(camera.position.x - x, camera.position.z - z);
  if (ev.kind === 'kill') {
    const len = ev.len || 20;
    const s = clamp(len / 18, 0.7, 4);
    const d = camD(ev.x, ev.z);
    fx.explosion(ev.x, 4, ev.z, s, d);
    audio.boom(Math.min(1.5, len / 20 + 0.5), d);
    if (len > 40)
      for (let i = 1; i <= Math.min(5, len / 30); i++)
        setTimeout(() => fx.explosion(ev.x + rand(-0.4, 0.4) * len, 3, ev.z + rand(-0.4, 0.4) * len, s * 0.6, d), i * 380);
    if (ev.by === net.id) {
      const tag = ev.live ? ' <span style="color:#4ade80">[REAL VESSEL ×2]</span>' : '';
      msg(`💥 ${ev.name} (${typeLabel(ev.boatKind)}) +${(ev.pts || 0).toLocaleString()}${tag}`, 'big', 3500);
      if (FLAVOUR[ev.boatKind]) msg(FLAVOUR[ev.boatKind], '', 4000);
    }
    if (ev.rocketId != null) deadRockets.add(ev.rocketId);
  } else if (ev.kind === 'hit') {
    const d = camD(ev.x, ev.z);
    fx.explosion(ev.x, Math.max(0.4, ev.y || 0.5), ev.z, ev.ground ? 0.5 : 0.4, d);
    audio.boom(ev.ground ? 0.5 : 0.35, d);
    if (ev.rocketId != null) deadRockets.add(ev.rocketId);
  } else if (ev.kind === 'splash') {
    fx.splash(ev.x, ev.z, 0.8);
    const d = camD(ev.x, ev.z);
    fx.explosion(ev.x, 0.5, ev.z, 0.35, d);
    audio.splash();
    if (ev.range && ev.by === net.id) msg('Out of range. Get closer!', 'warn', 1800);
    if (ev.rocketId != null) deadRockets.add(ev.rocketId);
  } else if (ev.kind === 'ram' && ev.by === net.id) {
    fx.shake += ev.police ? 0.6 : 0.35;
    audio.splash();
    if (ev.police) msg('🚔 Rammed by the harbour police!', 'warn', 1800);
  } else if (ev.kind === 'ditch') {
    fx.splash(ev.x, ev.z, ev.board ? 1.4 : 2.6);
    audio.splash();
    if (ev.by === net.id) {
      if (ev.board) msg('🏄 On the board beside the Galeb. Aim up to hit enemy jets — rockets reach 700 m. <kbd>E</kbd> or ram a boat to hide.', 'big', 5500);
      else msg('💦 Ditched. The Galeb settles. You climb out in 3 s.', 'big', 3000);
    }
  } else if (ev.kind === 'boarded' && ev.to === net.id) {
    msg(`🥷 Hidden aboard ${esc(ev.name)}. <kbd>E</kbd> to hop back on the board.`, 'big', 3500);
  } else if (ev.kind === 'bailboard' && ev.to === net.id) {
    msg('Back on the board.', '', 2000);
  } else if (ev.kind === 'noboard' && ev.to === net.id) {
    msg('No boat close enough. Get alongside one.', 'warn', 1600);
  } else if (ev.kind === 'eject') {
    fx.explosion(ev.x, 2, ev.z, 1.1, camD(ev.x, ev.z));
    audio.boom(0.7, camD(ev.x, ev.z));
    if (ev.to === net.id) msg(`💥 ${esc(ev.name)} was sunk under you. Spawned with your flight.`, 'warn', 3500);
  } else if (ev.kind === 'crash' && ev.by === net.id) {
    state.crashed = true;
    msg(ev.what === 'boat' ? '💥 You flew into a ship.' : '💥 You flew into the ground.', 'big', 2500);
    fx.explosion(ev.x, ev.y || 2, ev.z, 1.6, camD(ev.x, ev.z));
    audio.boom(1, camD(ev.x, ev.z));
    fx.shake += 1;
  } else if (ev.kind === 'crash') {
    fx.explosion(ev.x, ev.y || 2, ev.z, 1.2, camD(ev.x, ev.z));
    audio.boom(0.8, camD(ev.x, ev.z));
  } else if (ev.kind === 'shore' && ev.by === net.id) {
    msg('🪨 That was the shore.', 'warn', 1500);
    fx.shake += 0.5;
  } else if (ev.kind === 'police' && ev.by === net.id) msg('🚨 Harbour police incoming!', 'warn', 2500);
  else if (ev.kind === 'calm' && ev.by === net.id) msg('The harbour police lost interest.', 'warn');
  else if (ev.kind === 'realferry') msg('📡 The real Kamenari ferry is on AIS. The simulated ones went home.', 'live', 5000);
  else if (ev.kind === 'rebuilt') msg(`📡 ${ev.name || 'MMSI ' + ev.mmsi} is back on AIS. Rebuilt suspiciously fast.`, 'live');
  else if (ev.kind === 'rocket' && ev.owner !== net.id) {
    const d = camD(ev.x, ev.z);
    if (d < 500) audio.launch();
  }
}

// ------------------------------------------------------------------ HUD
const msgBox = $('msgs');
function msg(html, cls = '', ms = 3500) {
  const d = document.createElement('div');
  d.innerHTML = html;
  if (cls) d.className = cls;
  msgBox.appendChild(d);
  while (msgBox.children.length > 5) msgBox.firstChild.remove();
  setTimeout(() => (d.style.opacity = '0'), ms);
  setTimeout(() => d.remove(), ms + 700);
}
function renderFeed() {
  const live = feedStatus.state === 'live';
  $('feed').classList.toggle('live', live && feedStatus.vessels > 0);
  $('feedtxt').textContent = feedStatus.msg;
  const wxCredit = weather.frame?.attribution ? ` · Weather: ${weather.frame.attribution}` : '';
  // full Copernicus credit is in the README
  const demCredit = world?.demSource === 'synthetic' ? '' : ' · Terrain: Copernicus DEM © DLR e.V., © Airbus DS, provided under COPERNICUS by the EU and ESA';
  if (feedStatus.source && feedStatus.source !== 'none') $('attrib').textContent = `Coastline © OpenStreetMap contributors${demCredit} · Vessel data: ${feedStatus.attribution || feedStatus.source} (not for navigation)${wxCredit}`;
  else $('attrib').textContent = `Coastline © OpenStreetMap contributors${demCredit} · Vessel data: AIS Trail${wxCredit}`;
  const sf = $('startfeed');
  if (sf)
    sf.innerHTML =
      feedStatus.state === 'nokey'
        ? 'Live AIS is off, so all boats are simulated.'
        : feedStatus.msg + (live ? '<br>Real vessels are labelled <span style="color:#4ade80">LIVE AIS</span> and score double.' : '');
}

const ammoEl = $('ammo');
let hudT = 0;
// Held across the horn so a speed wobble doesn't flash the warning on and off.
let stallNote = 'fly';
function stallAlert(air) {
  const el = $('stallread');
  const speedo = $('speedo');
  if (!air || !player.alive) {
    stallNote = 'fly';
    el.classList.add('hidden');
    speedo.classList.remove('warn', 'stall');
    return;
  }
  const a = planeAero(player);
  let state = a.state;
  if (stallNote === 'warn' && state === 'fly' && a.speed < a.warn + 4) state = 'warn';
  if (stallNote === 'stall' && state !== 'fly' && a.speed < a.vs + 3) state = 'stall';
  el.classList.toggle('hidden', state === 'fly');
  el.classList.toggle('stall', state === 'stall');
  el.textContent = state === 'stall' ? 'STALL' : 'STALL WARNING';
  speedo.classList.toggle('warn', state === 'warn');
  speedo.classList.toggle('stall', state === 'stall');
  if (state === 'stall') fx.shake = Math.max(fx.shake, 0.22);
  else if (state === 'warn') fx.shake = Math.max(fx.shake, 0.07);
  if (state === stallNote) return;
  if (state === 'warn' && stallNote !== 'stall') msg('⚠ Stall warning. Nose down and add power.', 'warn', 2500);
  else if (state === 'stall') msg('⚠ STALL. The nose is dropping.', 'warn', 2500);
  stallNote = state;
}
function updateHud(dt, stats) {
  $('hp').firstChild.style.width = player.health + '%';
  $('kmh').textContent = Math.round(Math.abs(player.speed) * 3.6);
  $('speedo').classList.toggle('fast', player.speed > 60);
  const air = isPlane(player);
  $('cross').classList.toggle('air', air && state.mode === 'play');
  $('altread').classList.toggle('hidden', !air);
  if (air) $('altm').textContent = String(Math.max(0, Math.round(player.alt || 0)));
  stallAlert(air);
  $('hurt').style.opacity = player.hurtT < 0.4 ? String(0.9 - player.hurtT * 2) : player.health < 30 ? '0.35' : '0';
  hudT -= dt;
  if (hudT > 0) return;
  hudT = 0.1;
  $('score').textContent = state.score.toLocaleString();
  const mult = Math.min(4, 1 + (state.combo - 1) * 0.5);
  $('combo').textContent = state.comboT > 0 && state.combo > 1 ? `COMBO ×${mult.toFixed(1)}` : '';
  const pct = stats.total ? Math.round((stats.sunk / stats.total) * 100) : 0;
  $('disrupt').textContent = gameMode?.id === 'dogfight' ? `Shot down: ${state.kills}` : `Traffic disrupted: ${pct}%  ·  ${state.kills} sunk`;
  $('disruptbar').firstChild.style.width = pct + '%';
  const stars = Math.ceil(state.heat - 0.01);
  $('heat').innerHTML = '<b>' + '★'.repeat(Math.max(0, stars)) + '</b>' + '★'.repeat(Math.max(0, 5 - stars));
  let s = '';
  if (player.role === 'police') s = '<span class="nob">No bazooka: net (click/F), then ram</span>';
  else if (player.role === 'smuggler') s = player.cool > 0 ? `<i class="e"></i><span>BAZOOKA ${Math.ceil(player.cool)}s</span>` : '<i></i><span>BAZOOKA READY</span>';
  else {
    for (let i = 0; i < MAG; i++) s += `<i class="${i < player.ammo && player.reload <= 0 ? '' : 'e'}"></i>`;
    if (player.reload > 0) s += '<span>RELOADING</span>';
  }
  ammoEl.innerHTML = s;
  updateNetHud();
  updateWxHud();
  $('fuelwrap').classList.toggle('hidden', player.role !== 'smuggler');
  if (player.role === 'smuggler') {
    $('fuel').firstChild.style.width = (player.fuel ?? 1) * 100 + '%';
    $('fuellbl').textContent = player.disguise ? ((player.fuel ?? 1) >= 1 ? 'FUEL · full' : 'FUEL · refuelling') : player.fuel <= 0 ? 'FUEL · EMPTY, steal a boat (E)' : 'FUEL';
    $('fuel').classList.toggle('low', (player.fuel ?? 1) < 0.25);
  }
  updateActHint();
  if (isSmuggler()) {
    smugglerHud();
    renderBoard();
    renderFeed();
    return;
  }
  if (gameMode?.id === 'dogfight') {
    dogfightHud();
    renderBoard();
    renderFeed();
    return;
  }
  const goal = gameMode?.goal;
  const goalBoat = goal ? boats.boats.get(goal.boatId) : null;
  let best = goalBoat && goalBoat.alive ? goalBoat : null,
    bd = Infinity;
  if (!best)
    for (const b of boats.boats.values()) {
      if (!b.alive || b.kind === 'police') continue;
      const d = Math.hypot(b.x - player.x, b.z - player.z) * (b.live ? 0.5 : 1);
      if (d < bd) {
        bd = d;
        best = b;
      }
    }
  if (best) {
    const d = Math.hypot(best.x - player.x, best.z - player.z);
    const rel = angleDiff(bearingOf(player.x, player.z, best.x, best.z), player.h);
    $('arrow').style.transform = `rotate(${rel}rad)`;
    $('arrow').style.color = best === goalBoat ? '#f43f5e' : best.live ? '#4ade80' : '#fbbf24';
    $('tname').textContent = best === goalBoat ? `TARGET · ${fmtD(d)}` : `${best.name} · ${fmtD(d)}${best.live ? ' · LIVE' : ''}`;
  }
  const gEl = $('goal');
  if (goal) {
    gEl.classList.remove('hidden');
    $('goaltxt').textContent = `${goal.name} (${goal.label || typeLabel(goal.kind)}) ${goal.place}${goal.live ? ' · LIVE' : ''}`;
  } else if (gameMode?.id === 'bounty') {
    gEl.classList.remove('hidden');
    $('goaltxt').textContent = 'Picking a target…';
  } else gEl.classList.add('hidden');
  $('goallbl').textContent = '🎯 TARGET';
  renderBoard();
  renderFeed();
}

// Weather pill: Boka time (sky time), the shared description at our spot, where the data came from.
function updateWxHud() {
  const x = player ? player.x : camera.position.x,
    z = player ? player.z : camera.position.z;
  const F = weather.frame;
  const txt = F || weather.source ? describe(F, x, z, net.sharedNow()) : '';
  const tag = weather.source;
  const clock = dayNight.clock();
  $('wx').classList.remove('hidden');
  $('wxtxt').textContent = txt ? `${clock} · ${txt}` : clock;
  $('wxsrc').textContent = tag;
  const sw = $('startwx');
  const ev = dayNight.nextEventText();
  if (sw) sw.textContent = `${txt ? `Weather on the bay: ${txt}${tag ? ' · ' + tag : ''} · ` : ''}${clock} in Boka${ev ? ' · ' + ev : ''}`;
}

const fmtD = (d) => (d > 1000 ? (d / 1000).toFixed(1) + ' km' : Math.round(d) + ' m');
const fmtTime = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

function dogfightHud() {
  const mine = player.team === 'red' ? 'red' : 'blue';
  let best = null;
  let bd = Infinity;
  for (const q of net.latest?.players || []) {
    if (!q || q.id === net.id || !q.alive || q.team === mine) continue;
    const d = Math.hypot(q.x - player.x, (q.alt || 0) - (player.alt || 0), q.z - player.z);
    if (d < bd) {
      bd = d;
      best = q;
    }
  }
  $('goal').classList.remove('hidden');
  const red = gameMode.red || 0;
  const blue = gameMode.blue || 0;
  $('goallbl').textContent = gameMode.winner ? (gameMode.winner === 'red' ? '🔴 RED WINS' : '🔵 BLUE WINS') : mine === 'red' ? '🔴 RED' : '🔵 BLUE';
  const where = isPlane(player) ? (player.plunge ? 'Going down' : 'Galeb G-4') : player.disguise ? 'Hidden in a boat' : 'On a board';
  $('goaltxt').textContent = `${where} · RED ${red} — BLUE ${blue} · first to ${gameMode.goal || 10}`;
  if (best) pointArrow(best.x, best.z, mine === 'red' ? '#60a5fa' : '#fb7185', `${best.craft === 'plane' ? 'GALEB' : 'BOARD'} · ${fmtD(bd)}`);
  else $('tname').textContent = 'No enemies up';
}

function pointArrow(x, z, color, text) {
  const rel = angleDiff(bearingOf(player.x, player.z, x, z), player.h);
  $('arrow').style.transform = `rotate(${rel}rad)`;
  $('arrow').style.color = color;
  $('tname').textContent = text;
}

function smugglerHud() {
  const m = gameMode;
  $('goal').classList.remove('hidden');
  const set = (lbl, txt) => {
    $('goallbl').textContent = lbl;
    $('goaltxt').textContent = txt;
  };
  if (m.phase === 'waiting') {
    set('📦 SMUGGLER RUN', 'Waiting for a second player…');
    $('tname').textContent = 'Free roam until someone joins';
    return;
  }
  if (m.phase === 'over') {
    set('ROUND OVER', resultText(m.result, String) + ' Next round starting…');
    return;
  }
  const clock = fmtTime(m.timeLeft || 0);
  const pa = m.party;
  if (player.role === 'smuggler' && m.port) {
    const d = Math.hypot(m.port.x - player.x, m.port.z - player.z);
    let ptxt = '';
    if (pa && pa.dosed) ptxt = ` · 💊 overdose in ${pa.odLeft}s`;
    else if (pa) ptxt = ` · 🎉 party ${fmtD(Math.hypot(pa.x - player.x, pa.z - player.z))}${m.dealCool > 0 ? ` (restock ${m.dealCool}s)` : ''}`;
    set('📦 SMUGGLER', `Reach Kotor port · ${fmtD(d)} · ${clock}${player.disguise ? ' · disguised' : ''}${m.exposed ? ' · SPOTTED' : ''}${ptxt}`);
    pointArrow(m.port.x, m.port.z, '#fbbf24', `KOTOR PORT · ${fmtD(d)}`);
  } else if (pa && pa.dosed) {
    // An overdose loses the round outright, so it outranks chasing the smuggler.
    const d = Math.hypot(pa.x - player.x, pa.z - player.z);
    set('💊 OVERDOSE IN ' + pa.odLeft + 's', `Break up the party ${pa.place} · ${fmtD(d)} · ${clock}`);
    pointArrow(pa.x, pa.z, '#e879f9', `PARTY · ${fmtD(d)}`);
  } else {
    const q = m.quarry;
    const who = m.smugglerName || 'the smuggler';
    if (q) {
      const d = Math.hypot(q.x - player.x, q.z - player.z);
      set('🚔 POLICE', q.seen ? `Stop ${who} · ${fmtD(d)} · ${clock}` : `${who} vanished ${q.age}s ago, probably in a boat · ${clock}`);
      pointArrow(q.x, q.z, q.seen ? '#f43f5e' : '#94a3b8', q.seen ? `SMUGGLER · ${fmtD(d)}` : `LAST SEEN · ${fmtD(d)}`);
    } else set('🚔 POLICE', `Find ${who} before he reaches Kotor · ${clock}`);
  }
}

// "E: steal …" when the smuggler is alongside a boat, "E: bail out" when he's driving one.
function nearestStealable() {
  let best = null,
    bd = Infinity;
  for (const b of boats.boats.values()) {
    if (!b.alive || b.kind === 'police' || b.smuggler || gameMode?.party?.ids?.includes(b.id)) continue;
    const dx = player.x - b.x,
      dz = player.z - b.z;
    if (Math.abs(dx) > 300 || Math.abs(dz) > 300) continue;
    const fx = Math.sin(b.h),
      fz = -Math.cos(b.h);
    const gap = Math.max(Math.abs(dx * fx + dz * fz) - b.len / 2, Math.abs(dx * -fz + dz * fx) - b.beam / 2, 0);
    if (gap < SMUGGLER.stealRange && gap < bd) {
      bd = gap;
      best = b;
    }
  }
  return best;
}
function nearestBoardBoat() {
  let best = null;
  let bd = Infinity;
  for (const b of boats.boats.values()) {
    if (!b.alive) continue;
    const dx = player.x - b.x;
    const dz = player.z - b.z;
    if (Math.abs(dx) > 80 || Math.abs(dz) > 80) continue;
    const fx = Math.sin(b.h);
    const fz = -Math.cos(b.h);
    const gap = Math.max(Math.abs(dx * fx + dz * fz) - b.len / 2, Math.abs(dx * -fz + dz * fx) - b.beam / 2, 0);
    if (gap < SMUGGLER.stealRange && gap < bd) {
      bd = gap;
      best = b;
    }
  }
  return best;
}
function updateActHint() {
  const el = $('acthint');
  let txt = '';
  if (gameMode?.id === 'dogfight' && !isPlane(player) && player.alive && state.mode === 'play') {
    if ((player.ditchT || 0) > 0 || player.ditchHold) txt = 'Climbing out of the Galeb…';
    else if (player.disguise) txt = '<kbd>E</kbd> back onto the board';
    else {
      const b = nearestBoardBoat();
      if (b) txt = `<kbd>E</kbd> hide in ${esc(b.name)}`;
    }
  } else if (isSmuggler() && gameMode.phase === 'live' && player.role === 'smuggler' && player.alive) {
    if (player.disguise) txt = (player.fuel ?? 1) >= 1 ? '<kbd>E</kbd> bail out onto the jet surf (full tank)' : `<kbd>E</kbd> bail out · refuelling ${Math.round((player.fuel ?? 1) * 100)}%`;
    else {
      const b = nearestStealable();
      if (b) txt = `<kbd>E</kbd> steal ${esc(b.name)}`;
    }
    const pa = gameMode.party;
    if (pa && !pa.dosed && Math.hypot(pa.x - player.x, pa.z - player.z) < (gameMode.dealRange || 45)) {
      const g = gameMode.dealCool > 0 ? `💊 restocking, ${gameMode.dealCool}s` : '<kbd>G</kbd> 💊 sell to the party';
      txt = txt ? `${txt} · ${g}` : g;
    }
  }
  el.innerHTML = txt;
  el.classList.toggle('hidden', !txt);
}

function updateNetHud() {
  $('netwrap').classList.toggle('hidden', player.role === 'smuggler' || (gameMode?.id === 'dogfight' && isPlane(player)));
  const ready = state.netCool <= 0;
  $('netbar').firstChild.style.width = (ready ? 100 : (1 - state.netCool / NET_COOLDOWN) * 100) + '%';
  $('netlbl').textContent = ready ? (player.role === 'police' ? 'NET READY · CLICK/F' : 'NET READY · F') : `NET ${Math.ceil(state.netCool)}s`;
  $('netlbl').classList.toggle('ready', ready);
  $('netted').classList.toggle('hidden', !(player.netT > 0 && player.alive));
}

function renderBoard() {
  const el = $('board');
  if (gameMode?.id === 'dogfight') {
    const list = [...(gameMode.roster || [])].sort((a, b) => (b.kills || 0) - (a.kills || 0) || String(a.name).localeCompare(String(b.name)));
    el.classList.remove('hidden');
    el.innerHTML =
      `<div class="bh">DOG FIGHT</div>` +
      list
        .map((p) => {
          const col = p.team === 'red' ? '#fb7185' : '#60a5fa';
          return `<div class="${p.id === net.id ? 'me' : ''}"><span style="color:${col}">${p.team === 'red' ? 'RED' : 'BLUE'} ${esc(p.name || p.id)}</span><b>${p.kills || 0}</b></div>`;
        })
        .join('');
    return;
  }
  if (gameMode?.id !== 'bounty' && !isSmuggler()) {
    el.classList.add('hidden');
    return;
  }
  // The roster lists everyone, even a smuggler the police can't currently see.
  const icon = { smuggler: '📦 ', police: '🚔 ' };
  const list = [...(gameMode.roster || net.latest?.players || [])].sort((a, b) => (b.goals || 0) - (a.goals || 0) || String(a.name).localeCompare(String(b.name)));
  el.classList.remove('hidden');
  el.innerHTML =
    `<div class="bh">${isSmuggler() ? 'ROUNDS WON' : 'GOALS'}</div>` +
    list.map((p) => `<div class="${p.id === net.id ? 'me' : ''}"><span>${icon[p.role] || ''}${esc(p.name || p.id)}</span><b>${p.goals || 0}</b></div>`).join('');
}
function bearingOf(x1, z1, x2, z2) {
  return Math.atan2(x2 - x1, -(z2 - z1));
}
function boatStats() {
  let total = 0,
    sunk = 0;
  for (const b of boats.boats.values()) {
    if (b.kind === 'police') continue;
    total++;
    if (!b.alive) sunk++;
  }
  return { total, sunk };
}

const mm = $('minimap').getContext('2d');
// Boats, rings for what you're after, other surfers and your own arrow, in canvas coords from `proj`.
// `edge`, when given, pins off-screen rings to a circle of that radius around (cx, cy).
function drawMarkers(c, proj, scale, edge = null) {
  const W = c.canvas.width,
    H = c.canvas.height;
  for (const b of boats.boats.values()) {
    const [x, y] = proj(b.x, b.z);
    if (x < -5 || y < -5 || x > W + 5 || y > H + 5) continue;
    c.fillStyle = !b.alive ? '#555' : b.smuggler ? '#f43f5e' : b.kind === 'police' ? '#60a5fa' : b.live ? '#4ade80' : '#fbbf24';
    const r = Math.max(2.5, Math.min(7, b.len * scale * 0.6 + 2));
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }
  // A ring for something you're after; off the minimap it's pinned to the rim so you know which way to go.
  const ring = (wx, wz, color, dashed = false) => {
    let [x, y] = proj(wx, wz);
    if (edge) {
      const off = Math.hypot(x - edge.cx, y - edge.cy);
      if (off > edge.r) {
        x = edge.cx + ((x - edge.cx) / off) * edge.r;
        y = edge.cy + ((y - edge.cy) / off) * edge.r;
      }
    }
    c.strokeStyle = color;
    c.lineWidth = 3;
    c.setLineDash(dashed ? [3, 3] : []);
    c.beginPath();
    c.arc(x, y, 7 + Math.sin(performance.now() / 180) * 1.5, 0, Math.PI * 2);
    c.stroke();
    c.setLineDash([]);
    c.lineWidth = 1;
  };
  const gb = gameMode?.goal ? boats.boats.get(gameMode.goal.boatId) : null;
  if (gb && gb.alive) ring(gb.x, gb.z, '#f43f5e');
  if (isSmuggler() && gameMode.port) ring(gameMode.port.x, gameMode.port.z, '#fbbf24');
  const pa = isSmuggler() ? gameMode.party : null;
  if (pa) ring(pa.x, pa.z, pa.dosed ? (Math.floor(performance.now() / 250) % 2 ? '#e879f9' : '#f43f5e') : '#e879f9', !pa.dosed);
  const q = isSmuggler() ? gameMode.quarry : null;
  if (q) ring(q.x, q.z, q.seen ? '#f43f5e' : '#94a3b8', !q.seen);
  for (const v of remotes.map.values()) {
    const [x, y] = proj(v.group.position.x, v.group.position.z);
    c.fillStyle = v.team === 'red' ? '#fb7185' : v.team === 'blue' ? '#60a5fa' : v.role === 'smuggler' ? '#f43f5e' : v.role === 'police' ? '#60a5fa' : '#67e8f9';
    c.fillRect(x - 3, y - 3, 6, 6);
  }
  const [px, py] = proj(player.x, player.z);
  c.save();
  c.translate(px, py);
  c.rotate(player.h);
  c.fillStyle = '#fff';
  c.strokeStyle = 'rgba(0,0,0,.6)';
  c.beginPath();
  c.moveTo(0, -9);
  c.lineTo(6, 7);
  c.lineTo(0, 3);
  c.lineTo(-6, 7);
  c.closePath();
  c.fill();
  c.stroke();
  c.restore();
}

function drawMinimap() {
  const S = 230,
    R = 2200,
    k = S / (2 * R);
  mm.save();
  mm.clearRect(0, 0, S, S);
  mm.beginPath();
  mm.arc(S / 2, S / 2, S / 2, 0, Math.PI * 2);
  mm.clip();
  mm.fillStyle = '#4a5a3a';
  mm.fillRect(0, 0, S, S);
  const cx = (player.x - world.xmin) / world.CELL,
    cz = (player.z - world.zmin) / world.CELL,
    rc = R / world.CELL;
  mm.imageSmoothingEnabled = true;
  mm.drawImage(world.mapCanvas, cx - rc, cz - rc, rc * 2, rc * 2, 0, 0, S, S);
  // Rain radar over the map, moved along with the rain since the frame's time.
  const rad = weather.radarCanvas(world);
  if (rad) {
    const pxW = rad.canvas.width / rad.w;
    mm.drawImage(rad.canvas, (player.x - R - rad.dx - rad.x0) * pxW, (player.z - R - rad.dz - rad.z0) * pxW, 2 * R * pxW, 2 * R * pxW, 0, 0, S, S);
  }
  mm.strokeStyle = 'rgba(255,255,255,.35)';
  mm.beginPath();
  mm.arc(S / 2, S / 2, 150 * k, 0, Math.PI * 2);
  mm.stroke();
  drawMarkers(mm, (wx, wz) => [S / 2 + (wx - player.x) * k, S / 2 + (wz - player.z) * k], k, { cx: S / 2, cy: S / 2, r: S / 2 - 9 });
  mm.restore();
  mm.fillStyle = 'rgba(255,255,255,.8)';
  mm.font = 'bold 12px system-ui';
  mm.fillText('N', S / 2 - 4, 14);
}

// The whole bay on M. The game keeps running underneath, so you can glance at it mid-chase.
let bigMapOpen = false;
const bm = $('bigmap').getContext('2d');
function toggleBigMap(on = !bigMapOpen) {
  bigMapOpen = on && (state.mode === 'play' || state.mode === 'over');
  $('bigmapwrap').classList.toggle('hidden', !bigMapOpen);
  if (bigMapOpen) drawBigMap();
}
function drawBigMap() {
  const mc = world.mapCanvas;
  const fit = Math.min((innerWidth * 0.92) / mc.width, (innerHeight * 0.86) / mc.height);
  const cw = Math.round(mc.width * fit),
    ch = Math.round(mc.height * fit);
  const cv = bm.canvas;
  if (cv.width !== cw || cv.height !== ch) {
    cv.width = cw;
    cv.height = ch;
  }
  const k = fit / world.CELL; // canvas px per metre
  const proj = (wx, wz) => [(wx - world.xmin) * k, (wz - world.zmin) * k];
  bm.imageSmoothingEnabled = true;
  bm.drawImage(mc, 0, 0, cw, ch);
  const rad = weather.radarCanvas(world);
  if (rad) {
    const [rx, ry] = proj(rad.x0 + rad.dx, rad.z0 + rad.dz);
    bm.drawImage(rad.canvas, rx, ry, rad.w * k, rad.h * k);
  }
  bm.font = '600 12px system-ui';
  bm.textAlign = 'center';
  for (const pl of PLACE_LIST) {
    const [x, y] = proj(pl.x, pl.z);
    bm.fillStyle = 'rgba(0,0,0,.55)';
    bm.fillText(pl.name, x + 1, y + 1);
    bm.fillStyle = 'rgba(255,255,255,.85)';
    bm.fillText(pl.name, x, y);
  }
  bm.textAlign = 'start';
  // Markers scale up a little so they read at full-screen size.
  drawMarkers(bm, proj, Math.max(k, 0.05));
}

// ------------------------------------------------------------------ camera
const camPos = new THREE.Vector3(0, 10, 20),
  camLook = new THREE.Vector3(),
  desired = new THREE.Vector3(),
  lookPt = new THREE.Vector3();
function updateCamera(dt, t) {
  const f = aimDir();
  if (state.mode === 'menu') {
    camera.up.set(0, 1, 0);
    const a = t * 0.08;
    const py = isPlane(player) ? player.alt || PLANE.spawnAlt : 2;
    desired.set(player.x + Math.sin(a) * 60, py + 18, player.z + Math.cos(a) * 60);
    camPos.lerp(desired, 1 - Math.exp(-dt * 2));
    camera.position.copy(camPos);
    camera.lookAt(player.x, py, player.z);
    return;
  }
  const air = isPlane(player);
  const spd = Math.max(0, player.speed);
  const back = (air ? 26 : 13) + spd * (air ? 0.05 : 0.07) + (player.disguise ? player.disguise.len * 0.9 : 0);
  if (air) {
    const b = planeBasis(player);
    const py = player.alt || 0;
    // Stay behind the nose, but keep the horizon level. Roll tilts the jet, not the view.
    const hx = Math.sin(player.h);
    const hz = -Math.cos(player.h);
    desired.set(player.x - b.nose.x * back, py - b.nose.y * back + 6, player.z - b.nose.z * back);
    lookPt.set(player.x + b.nose.x * 14 + hx * 0.5, py + b.nose.y * 14 + 1.2, player.z + b.nose.z * 14 + hz * 0.5);
    camera.up.set(0, 1, 0);
  } else if (gameMode?.id === 'dogfight') {
    camera.up.set(0, 1, 0);
    const dir = noseDir(player);
    const camBack = back;
    desired.set(player.x - dir.x * camBack, Math.max(1.6, 2.4 + (player.disguise ? 2 : 0)), player.z - dir.z * camBack);
    lookPt.set(player.x + dir.x * 28, 1.6 + dir.y * 28, player.z + dir.z * 28);
  } else {
    camera.up.set(0, 1, 0);
    const p = look.pitch + 0.12;
    const flat = back * Math.cos(p);
    desired.set(player.x - f.x * flat, Math.max(1.4, 2.5 + back * Math.sin(p)), player.z - f.z * flat);
    lookPt.set(player.x + f.x * 16, 2.2, player.z + f.z * 16);
  }
  desired.y = Math.max(desired.y, world.heightAt(desired.x, desired.z) + 3);
  camPos.lerp(desired, 1 - Math.exp(-dt * (look.idle < 0.3 ? 14 : 7)));
  camLook.lerp(lookPt, 1 - Math.exp(-dt * (look.idle < 0.3 ? 20 : 10)));
  camera.position.copy(camPos);
  const sh = fx.shake * fx.shake;
  camera.position.x += rand(-1, 1) * sh * 0.9;
  camera.position.y += rand(-1, 1) * sh * 0.9;
  camera.lookAt(camLook);
  const fov = Math.min(88, 62 + Math.max(0, player.speed - 30) * 0.32);
  if (player.boosting && spd > 60) fx.shake = Math.max(fx.shake, 0.12 + (spd - 60) * 0.003);
  if (Math.abs(camera.fov - fov) > 0.05) {
    camera.fov += (fov - camera.fov) * Math.min(1, dt * 4);
    camera.updateProjectionMatrix();
  }
}

// ------------------------------------------------------------------ speed effects
let wasSonic = false;
function speedFx(dt, playing) {
  const sp = player.speed;
  if (!playing) return;
  if (sp > 45) {
    const f = player.forward();
    const n = Math.min(6, Math.floor((sp - 45) / 12) + 1);
    for (let i = 0; i < n; i++) {
      const side = rand(-14, 14);
      const ahead = rand(25, 70);
      const gy = isPlane(player) ? (player.alt || 0) + rand(-2, 2) : rand(0.5, 7);
      fx.smoke.spawn(player.x + f.x * ahead - f.z * side, gy, player.z + f.z * ahead + f.x * side, 0, 0, 0, 1, 1, 1, rand(0.15, 0.35), rand(0.4, 0.8), { alpha: 0.55 });
    }
    const tail = sp / MAX_BOOST;
    const tailY = isPlane(player) ? player.alt || 0 : 0.6;
    for (let i = 0; i < 3; i++) fx.smoke.spawn(player.x - f.x * 1.6, tailY, player.z - f.z * 1.6, -f.x * rand(5, 15) + rand(-2, 2), rand(4, 10) * tail, -f.z * rand(5, 15) + rand(-2, 2), 0.95, 0.98, 1, rand(0.6, 1.4), rand(0.6, 1.1), { grav: -16, grow: 2.5, alpha: 0.7 });
  }
  const sonic = sp > MAX_BOOST * 0.88;
  if (sonic && !wasSonic) {
    fx.ring(player.x, player.z, 35, 0.6);
    fx.splash(player.x, player.z, 1.2);
    fx.shake += 0.5;
    audio.boom(0.45, 60);
    msg('💨 SONIC BOOM', 'big', 1200);
  }
  wasSonic = sp > MAX_BOOST * 0.8 && (wasSonic || sonic);
}

function stepLocal(dt, playing) {
  if (BOT && playing) applyBot();
  if (playing) updateLook(dt);
  physAcc += dt;
  let n = 0;
  const pin = playing ? input : { up: false, down: false, left: false, right: false, boost: false, fire: false, net: false, act: false, rudderL: false, rudderR: false, pitchUp: false, pitchDown: false };
  while (physAcc >= STEP && n < 4) {
    physAcc -= STEP;
    n++;
    if (playing && net.id) {
      seq++;
      const rec = {
        seq,
        up: !!pin.up,
        down: !!pin.down,
        left: !!pin.left,
        right: !!pin.right,
        boost: !!pin.boost,
        fire: !!pin.fire,
        net: !!pin.net,
        act: !!pin.act,
        aimYaw: player.aimYaw || 0,
        aimPitch: player.aimPitch || 0,
        rudderL: !!pin.rudderL,
        rudderR: !!pin.rudderR,
        pitchUp: !!pin.pitchUp,
        pitchDown: !!pin.pitchDown,
      };
      history.push(rec);
      if (history.length > 90) history.shift();
      net.send({ type: 'input', ...rec });
    }
    const keep = { ammo: player.ammo, reload: player.reload, cool: player.cool, health: player.health, alive: player.alive, hurtT: player.hurtT };
    // In the lobby the server holds a jet in place. Stepping it here would walk it off that spot.
    player.playing = !!playing;
    if (!(isPlane(player) && !playing)) stepPlayer(player, STEP, pin, world, weather.env);
    Object.assign(player, keep);
    const armed = player.role === 'smuggler' ? player.cool <= 0 : player.role !== 'police';
    if (playing && pin.fire && armed && performance.now() >= nextShot && player.ammo > 0 && player.reload <= 0 && player.alive) {
      nextShot = performance.now() + (player.role === 'smuggler' ? SMUGGLER.rocketCool * 1000 : 350);
      justFired = true;
    }
  }
}

// ------------------------------------------------------------------ loop
const clock = new THREE.Timer();
let frame = 0;
renderer.setAnimationLoop(() => {
  clock.update();
  const dt = Math.min(0.05, clock.getDelta());
  const t = clock.getElapsed();
  water.material.uniforms.time.value += dt * weather.waterTimeScale;
  fpsAcc += dt;
  fpsN++;
  if (fpsAcc >= 1) {
    fps = fpsN / fpsAcc;
    fpsAcc = fpsN = 0;
  }
  if (!world || !player) {
    camera.position.set(0, 40, 200);
    camera.lookAt(0, 0, 0);
    stepWeather(dt);
    renderer.render(scene, camera);
    return;
  }
  const playing = state.mode === 'play';
  stepLocal(dt, playing);
  player.pose(dt, t, playing ? input : null, Math.min(physAcc, STEP));
  player.setDisguise(player.disguise);
  if (myName) playerTag = setSurferLabel(player.group, playerTag, myName, player.health, player.role || '', player.team || '');
  if (playerTag?.sprite) playerTag.sprite.position.y = isPlane(player) ? 5.6 : 2.55;
  if (playerTag) playerTag.sprite.visible = !player.disguise;
  updateBeacon(t);
  updateParty(t);
  if (justFired) {
    justFired = false;
    muzzleFx();
  }
  speedFx(dt, playing);

  const view = net.sample(100);
  const rocketSample = net.sample(40);
  boats.apply(view.boats, dt, camera);
  updateWrecks();
  remotes.apply(view.players, dt, t, net.id);
  const rockets = (rocketSample.rockets || []).filter((r) => !deadRockets.has(r.id));
  rocketViews.apply(rockets, dt);
  netViews.apply(view.nets || [], dt);
  boats.goalId = gameMode?.goal?.boatId || null;
  playerWrap.visible = player.alive && player.netT > 0;
  if (net.latest) {
    const live = new Set((net.latest.rockets || []).map((r) => r.id));
    for (const id of deadRockets) if (!live.has(id)) deadRockets.delete(id);
  }

  let sirenLevel = 0;
  for (const b of boats.boats.values()) {
    if (!b.alive || b.kind !== 'police') continue;
    const d = Math.hypot(player.x - b.x, player.z - b.z);
    sirenLevel = Math.max(sirenLevel, clamp(1 - d / 900, 0, 1));
  }
  audio.setSiren(playing ? sirenLevel : 0);
  audio.setEngine(playing ? player.speed : 0);

  if (isPlane(player) && playing && player.alive && player.speed > 12) {
    const nose = planeBasis(player).nose;
    const tail = 7.2;
    const x = player.x - nose.x * tail;
    const y = (player.alt || 0) - nose.y * tail;
    const z = player.z - nose.z * tail;
    const hot = input.up ? 1 : 0.4;
    fx.fire.spawn(x, y, z, -nose.x * rand(8, 18), -nose.y * rand(8, 18), -nose.z * rand(8, 18), 1, 0.45 + hot * 0.4, 0.12, rand(0.5, 1.1), rand(0.15, 0.35), { grow: 1.2, drag: 1.5 });
  } else if (!isPlane(player) && Math.abs(player.speed) > 3) {
    const f = player.forward();
    const n = Math.abs(player.speed) > 35 ? 3 : 1;
    for (let i = 0; i < n; i++) fx.foam(player.x - f.x * 1.3 + rand(-0.3, 0.3), player.z - f.z * 1.3 + rand(-0.3, 0.3), rand(0.6, 1.1), 0.45, -f.z * rand(-2, 2), f.x * rand(-2, 2));
    if (input.boost && playing) fx.smoke.spawn(player.x - f.x * 1.4, 0.4, player.z - f.z * 1.4, -f.x * 8 + rand(-1, 1), rand(2, 5), -f.z * 8 + rand(-1, 1), 0.95, 0.98, 1, 0.8, 0.6, { grav: -10, grow: 2, alpha: 0.8 });
  }

  fx.update(dt);
  updateCamera(dt, t);
  stepWeather(dt);
  if (playing) {
    updateHud(dt, boatStats());
    if (frame % 3 === 0) {
      drawMinimap();
      if (bigMapOpen) drawBigMap();
    }
  } else {
    wxHudT -= dt;
    if (wxHudT <= 0) {
      wxHudT = 0.5;
      updateWxHud();
    }
  }
  if (playing && !player.alive && isSmuggler()) {
    // Smuggler Run brings everyone back on its own: no game-over screen.
    if (!deadNoted) {
      deadNoted = true;
      if (player.role === 'police' && performance.now() - selfDestructAt > 2000) msg('Washed up. Back on patrol in 3 s.', 'warn', 3000);
    }
  } else if (playing && !player.alive && gameMode?.id !== 'dogfight') {
    state.mode = 'over';
    const generation = ++overGen;
    $('cross').style.display = 'none';
    document.exitPointerLock?.();
    $('mousehint').classList.add('hidden');
    if (state.score > state.best) {
      state.best = state.score;
      localStorage.setItem('dosada-best', String(state.best));
    }
    setTimeout(() => {
      if (generation !== overGen || state.mode !== 'over') return;
      $('overtitle').textContent = state.downed ? 'SHOT DOWN' : state.crashed ? 'CRASHED' : 'WASHED UP';
      const goalsTxt = gameMode?.id === 'bounty' ? `<br>Goal points: <b>${state.goals}</b> (kept when you head back out)` : '';
      $('overtxt').innerHTML = `Score <b>${state.score.toLocaleString()}</b> · ${state.kills} boats sunk<br>Best: ${state.best.toLocaleString()}${goalsTxt}`;
      $('over').classList.remove('hidden');
    }, 1200);
  }
  frame++;
  renderer.render(scene, camera);
});

// Weather at the camera, then the rain box and the ambience (also in the lobby: it's the bay's weather).
let wxHudT = 0;
let fps = 60,
  fpsAcc = 0,
  fpsN = 0;
function stepWeather(dt) {
  weather.update(dt, camera.position.x, camera.position.z);
  const L = weather.local;
  const rainK = Math.min(1, Math.log1p(L.rain) / Math.log1p(40)); // 1 mm/h ~ 0.19, 5 ~ 0.49, 40 = 1
  // streaks follow the time of day's ambient light (weather already dims them), so rain doesn't glow at night
  const ambient = 0.3 + 0.7 * dayNight.B.daylight;
  rain.update(dt, camera, rainK, L.wind.u, L.wind.v, net.sharedNow() / 1000, 1 - 0.6 * Math.max(L.cloud * 0.6, L.storm), weather.flash, ambient);
  world?.setNight(dayNight.B.windows);
  boats?.setNight(dayNight.B.navLights, renderer.domElement.height);
  audio.setRain(rainK);
  audio.setWind(Math.min(1, (L.wind.speed + 0.4 * L.gust) / 22));
}

// For automated checks: a compact snapshot of what is on screen.
window.render_game_to_text = () => {
  const L = weather.local;
  const r2 = (v) => Math.round(v * 100) / 100;
  return JSON.stringify({
    mode: state.mode,
    player: player ? { x: r2(player.x), z: r2(player.z), speed: r2(player.speed) } : null,
    weather: {
      rain: r2(L.rain),
      cloud: r2(L.cloud),
      low: r2(L.low),
      wind: { u: r2(L.wind.u), v: r2(L.wind.v), speed: r2(L.wind.speed) },
      gust: r2(L.gust),
      vis: Math.round(L.vis),
      storm: r2(L.storm),
      ...weather.state,
      text: $('wxtxt').textContent,
      tag: weather.source,
    },
    fog: { near: Math.round(scene.fog.near), far: Math.round(scene.fog.far), color: '#' + scene.fog.color.getHexString() },
    sky: skyText(),
    rainDrops: rain.count,
    exposure: r2(renderer.toneMappingExposure),
    lights: { sun: r2(sunLight.intensity), sunColor: '#' + sunLight.color.getHexString(), hemi: r2(hemiLight.intensity), dir: [r2(sunLight.position.x / 1000), r2(sunLight.position.y / 1000), r2(sunLight.position.z / 1000)] },
    clock: net.clock,
    fps: Math.round(fps),
  });
};

function skyText() {
  const D = dayNight.B;
  const deg = (r) => Math.round((r * 1800) / Math.PI) / 10;
  return {
    time: dayNight.clock(),
    t: Math.round(D.t),
    setting: dayNight.setting.mode,
    next: dayNight.nextEventText(),
    sun: { az: deg(D.sun.az), el: deg(D.sun.el) },
    moon: { az: deg(D.moon.az), el: deg(D.moon.el), phase: Math.round(D.moon.phase * 1000) / 1000, illum: Math.round(D.moon.illum * 1000) / 1000 },
    daylight: Math.round(D.daylight * 100) / 100,
    night: Math.round(D.night * 100) / 100,
    moonLit: Math.round(D.moonLit * 100) / 100,
  };
}

// Kotor port in Smuggler Run: a gold light column and a ring on the water, seen from across the bay.
function updateBeacon(t) {
  const port = isSmuggler() ? gameMode.port : null;
  if (!port) {
    if (beacon) beacon.visible = false;
    return;
  }
  if (!beacon) {
    beacon = new THREE.Group();
    const mat = new THREE.MeshBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.28, depthWrite: false, fog: false });
    beacon.add(new THREE.Mesh(new THREE.CylinderGeometry(6, 6, 600, 16, 1, true), mat).translateY(300));
    const ring = new THREE.Mesh(new THREE.RingGeometry(port.r - 4, port.r, 64).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }));
    ring.position.y = 0.3;
    beacon.add(ring);
    scene.add(beacon);
  }
  beacon.visible = true;
  beacon.position.set(port.x, 0, port.z);
  // a little brighter at night, when it is the thing to steer for
  const nb = 1 + 0.9 * dayNight.B.night;
  beacon.children[0].material.opacity = (0.22 + Math.sin(t * 2) * 0.08) * nb;
  beacon.children[1].material.opacity = Math.min(1, 0.55 * nb);
}

// The Smuggler Run boat party: sweeping coloured light beams over the raft, the raid ring on the
// water once it's been dosed, and the music, louder and clearer the closer the camera is.
let partyFx = null;
const partyColor = new THREE.Color();
function updateParty(t) {
  const pa = isSmuggler() && gameMode.phase === 'live' ? gameMode.party : null;
  const cx = camera.position.x,
    cz = camera.position.z;
  if (!pa) {
    if (partyFx) partyFx.visible = false;
    audio.setParty(partyMusicUrl, Infinity);
    return;
  }
  const dir = camera.getWorldDirection(new THREE.Vector3());
  const camYaw = Math.atan2(dir.x, -dir.z);
  audio.setParty(partyMusicUrl, Math.hypot(pa.x - cx, pa.z - cz), angleDiff(bearingOf(cx, cz, pa.x, pa.z), camYaw));
  if (!partyFx) {
    partyFx = new THREE.Group();
    const beams = new THREE.Group();
    for (let i = 0; i < 6; i++) {
      const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.35, depthWrite: false, fog: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
      const beam = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 5, 160, 8, 1, true).translate(0, 80, 0), mat);
      beam.rotation.set(0.45, (i / 6) * Math.PI * 2, 0, 'YXZ');
      beams.add(beam);
    }
    partyFx.add(beams);
    const ring = new THREE.Mesh(new THREE.RingGeometry(1, 1.06, 64).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xe879f9, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false }));
    ring.position.y = 0.3;
    partyFx.add(ring);
    scene.add(partyFx);
  }
  partyFx.visible = true;
  partyFx.position.set(pa.x, 2, pa.z);
  const [beams, ring] = partyFx.children;
  beams.rotation.y = t * (pa.dosed ? 1.6 : 0.7);
  beams.children.forEach((b, i) => {
    partyColor.setHSL((t * 0.15 + i / 6) % 1, 1, 0.55);
    b.material.color.copy(partyColor);
    b.material.opacity = (0.18 + 0.17 * Math.max(0, Math.sin(t * 8 + i * 1.3))) * (1 + dayNight.B.night);
    b.rotation.x = 0.35 + Math.sin(t * 1.3 + i) * 0.2;
  });
  // The ring marks how close a cop has to get, once there's something to break up.
  ring.visible = pa.dosed;
  const r = gameMode.raidRange || 40;
  ring.scale.set(r, 1, r);
  ring.material.color.set(Math.floor(t * 4) % 2 ? 0xe879f9 : 0xf43f5e);
}

// ------------------------------------------------------------------ helpers
function makeWaterNormals(size = 256) {
  const data = new Uint8Array(size * size * 4);
  const waves = [];
  for (let i = 0; i < 24; i++) {
    const kx = Math.round(rand(-9, 9)),
      ky = Math.round(rand(-9, 9));
    if (!kx && !ky) continue;
    waves.push([kx, ky, Math.random() * 6.28, 1 / Math.hypot(kx, ky)]);
  }
  const hgt = (x, y) => {
    let s = 0;
    for (const [kx, ky, p, a] of waves) s += Math.sin(((kx * x + ky * y) / size) * 6.2832 + p) * a;
    return s;
  };
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const dx = hgt(x + 1, y) - hgt(x - 1, y),
        dy = hgt(x, y + 1) - hgt(x, y - 1);
      const v = new THREE.Vector3(-dx * 2.5, -dy * 2.5, 1).normalize();
      const o = (y * size + x) * 4;
      data[o] = (v.x * 0.5 + 0.5) * 255;
      data[o + 1] = (v.y * 0.5 + 0.5) * 255;
      data[o + 2] = (v.z * 0.5 + 0.5) * 255;
      data[o + 3] = 255;
    }
  const tex = new THREE.DataTexture(data, size, size);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return tex;
}

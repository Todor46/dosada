// Tiny synthesized sound effects (no audio files)
let ctx = null,
  master = null,
  noise = null,
  muted = false;
let engine = null,
  siren = null,
  rain = null,
  wind = null;

export function initAudio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    master = ctx.createGain();
    master.gain.value = 0.7;
    master.connect(ctx.destination);
    noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    // engine hum
    const o = ctx.createOscillator();
    o.type = 'sawtooth';
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 380;
    const g = ctx.createGain();
    g.gain.value = 0;
    o.connect(lp).connect(g).connect(master);
    o.start();
    engine = { o, g };
    // siren
    const so = ctx.createOscillator();
    so.type = 'square';
    const sg = ctx.createGain();
    sg.gain.value = 0;
    const slp = ctx.createBiquadFilter();
    slp.type = 'lowpass';
    slp.frequency.value = 1800;
    so.connect(slp).connect(sg).connect(master);
    so.start();
    siren = { o: so, g: sg };
    // weather beds: looping noise, shaped per voice, silent until the weather turns them up
    const rs = noiseSrc();
    const rhp = ctx.createBiquadFilter();
    rhp.type = 'highpass';
    rhp.frequency.value = 900;
    const rbp = ctx.createBiquadFilter();
    rbp.type = 'bandpass';
    rbp.frequency.value = 3200;
    rbp.Q.value = 0.5;
    const rg = ctx.createGain();
    rg.gain.value = 0;
    rs.connect(rhp).connect(rbp).connect(rg).connect(master);
    rs.start(0, 0.37);
    rain = { f: rbp, g: rg };
    const ws = noiseSrc();
    const wlp = ctx.createBiquadFilter();
    wlp.type = 'lowpass';
    wlp.frequency.value = 300;
    wlp.Q.value = 2.5;
    const wg = ctx.createGain();
    wg.gain.value = 0;
    ws.connect(wlp).connect(wg).connect(master);
    ws.start(0, 1.13);
    wind = { f: wlp, g: wg };
  }
  if (ctx.state === 'suspended') ctx.resume();
}

export function toggleMute() {
  muted = !muted;
  if (master) master.gain.value = muted ? 0 : 0.7;
  return muted;
}

function noiseSrc() {
  const s = ctx.createBufferSource();
  s.buffer = noise;
  s.loop = true;
  return s;
}

export function boom(intensity = 1, dist = 0) {
  if (!ctx) return;
  const t = ctx.currentTime;
  const vol = Math.min(1, intensity) * Math.max(0.08, 1 - dist / 900);
  const s = noiseSrc();
  const f = ctx.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.setValueAtTime(1600, t);
  f.frequency.exponentialRampToValueAtTime(90, t + 1.6);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 2.2);
  s.connect(f).connect(g).connect(master);
  s.start(t, Math.random());
  s.stop(t + 2.3);
  const o = ctx.createOscillator();
  o.frequency.setValueAtTime(90, t);
  o.frequency.exponentialRampToValueAtTime(28, t + 0.8);
  const og = ctx.createGain();
  og.gain.setValueAtTime(vol * 0.9, t);
  og.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
  o.connect(og).connect(master);
  o.start(t);
  o.stop(t + 1);
}

export function launch() {
  if (!ctx) return;
  const t = ctx.currentTime;
  const s = noiseSrc();
  const f = ctx.createBiquadFilter();
  f.type = 'bandpass';
  f.frequency.setValueAtTime(2400, t);
  f.frequency.exponentialRampToValueAtTime(500, t + 0.5);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.5, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
  s.connect(f).connect(g).connect(master);
  s.start(t, Math.random());
  s.stop(t + 0.7);
}

export function splash() {
  if (!ctx) return;
  const t = ctx.currentTime;
  const s = noiseSrc();
  const f = ctx.createBiquadFilter();
  f.type = 'highpass';
  f.frequency.value = 900;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.25, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
  s.connect(f).connect(g).connect(master);
  s.start(t, Math.random());
  s.stop(t + 0.6);
}

export function click() {
  if (!ctx) return;
  const t = ctx.currentTime;
  const o = ctx.createOscillator();
  o.type = 'square';
  o.frequency.value = 900;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.08, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
  o.connect(g).connect(master);
  o.start(t);
  o.stop(t + 0.06);
}

export function setEngine(speed) {
  if (!engine) return;
  engine.o.frequency.setTargetAtTime(38 + Math.abs(speed) * 2.2, ctx.currentTime, 0.1);
  engine.g.gain.setTargetAtTime(0.02 + Math.min(0.07, Math.abs(speed) * 0.0015), ctx.currentTime, 0.1);
}

export function setSiren(level) {
  if (!siren) return;
  const t = ctx.currentTime;
  siren.g.gain.setTargetAtTime(level * 0.06, t, 0.2);
  siren.o.frequency.setValueAtTime(Math.floor(t * 2) % 2 ? 640 : 860, t);
}

/** Rain hiss, 0..1. */
export function setRain(level) {
  if (!rain) return;
  const t = ctx.currentTime;
  const l = Math.max(0, Math.min(1, level));
  rain.g.gain.setTargetAtTime(l * 0.16, t, 0.5);
  rain.f.frequency.setTargetAtTime(2400 + l * 2200, t, 0.5);
}

/** Wind roar, 0..1. Two slow incommensurate sines on cutoff and level read as gusts. */
export function setWind(level) {
  if (!wind) return;
  const t = ctx.currentTime;
  const l = Math.max(0, Math.min(1, level));
  const gust = 0.5 + 0.3 * Math.sin(t * 0.37) + 0.2 * Math.sin(t * 1.13 + 1.7);
  wind.g.gain.setTargetAtTime(l * (0.05 + 0.09 * gust), t, 0.4);
  wind.f.frequency.setTargetAtTime(180 + l * 500 + gust * l * 500, t, 0.4);
}

/** Thunder from `dist` metres: a crack when close, then a few seconds of low rumble; silent past ~15 km. */
export function thunder(dist = 3000) {
  if (!ctx) return;
  const t = ctx.currentTime;
  const near = Math.max(0, 1 - dist / 15000);
  if (near <= 0) return;
  const vol = 0.06 + 0.7 * near * near;
  const len = 3 + 2 * (1 - near) + Math.random();
  if (dist < 2500) {
    const s = noiseSrc();
    const f = ctx.createBiquadFilter();
    f.type = 'highpass';
    f.frequency.value = 1400;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol * (1 - dist / 2500) * 0.9 + 0.05, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    s.connect(f).connect(g).connect(master);
    s.start(t, Math.random());
    s.stop(t + 0.4);
  }
  // rumble: lowpass falling with distance, a few swells as the sound arrives from different heights
  const s = noiseSrc();
  const f = ctx.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.setValueAtTime(200 + 900 * near, t);
  f.frequency.exponentialRampToValueAtTime(55, t + len);
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.08 + (1 - near) * 0.4);
  let at = t + 0.5;
  for (let i = 0; i < 3 && at < t + len - 1.2; i++) {
    g.gain.exponentialRampToValueAtTime(vol * (0.35 + Math.random() * 0.3), at);
    at += 0.3 + Math.random() * 0.5;
    g.gain.exponentialRampToValueAtTime(vol * (0.6 + Math.random() * 0.4) * (1 - i * 0.2), at);
    at += 0.2 + Math.random() * 0.4;
  }
  g.gain.exponentialRampToValueAtTime(0.0001, t + len);
  s.connect(f).connect(g).connect(master);
  s.start(t, Math.random());
  s.stop(t + len + 0.1);
  const o = ctx.createOscillator();
  o.frequency.setValueAtTime(48, t);
  o.frequency.exponentialRampToValueAtTime(26, t + len * 0.6);
  const og = ctx.createGain();
  og.gain.setValueAtTime(0.0001, t);
  og.gain.exponentialRampToValueAtTime(vol * 0.5, t + 0.15);
  og.gain.exponentialRampToValueAtTime(0.0001, t + len * 0.6);
  o.connect(og).connect(master);
  o.start(t);
  o.stop(t + len * 0.6 + 0.05);
}

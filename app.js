import { detectBPM } from './bpm.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => document.querySelectorAll(s);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* ---------- helpers ---------- */

function fmt(t, dec = 1) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(dec).padStart(dec ? dec + 3 : 2, '0')}`;
}

function parseTime(str) {
  str = String(str).trim();
  if (!str) return null;
  const parts = str.split(':').map(Number);
  if (parts.some((p) => !isFinite(p))) return NaN;
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

function parseYouTubeId(input) {
  input = input.trim();
  if (/^[\w-]{11}$/.test(input)) return { id: input, start: 0 };
  let url;
  try { url = new URL(input.includes('://') ? input : `https://${input}`); } catch { return null; }
  let id = null;
  const host = url.hostname.replace(/^www\.|^m\.|^music\./, '');
  if (host === 'youtu.be') id = url.pathname.slice(1, 12);
  else if (host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com')) {
    id = url.searchParams.get('v');
    const m = url.pathname.match(/\/(?:embed|shorts|live|v)\/([\w-]{11})/);
    if (!id && m) id = m[1];
  }
  if (!id || !/^[\w-]{11}$/.test(id)) return null;
  const t = url.searchParams.get('t') || url.searchParams.get('start');
  let start = 0;
  if (t) {
    const mm = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
    if (mm) start = (+mm[1] || 0) * 3600 + (+mm[2] || 0) * 60 + (+mm[3] || 0);
  }
  return { id, start };
}

/* ---------- playback engines ---------- */

class FileEngine {
  kind = 'file';
  minRate = 0.0625; // browsers refuse slower rates on media elements
  constructor(el) { this.el = el; }
  async load(file) {
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = URL.createObjectURL(file);
    this.el.src = this.url;
    await new Promise((res, rej) => {
      this.el.onloadedmetadata = res;
      this.el.onerror = () => rej(new Error('This browser cannot play that file.'));
    });
    this.el.onerror = null;
    this.el.preservesPitch = true;
    this.el.mozPreservesPitch = true;
    this.el.webkitPreservesPitch = true;
  }
  play() { return this.el.play(); }
  pause() { this.el.pause(); }
  get playing() { return !this.el.paused; }
  time() { return this.el.currentTime; }
  seek(t) { this.el.currentTime = t; }
  duration() { return this.el.duration || 0; }
  setRate(r) {
    const v = Math.max(this.minRate, r);
    this.el.defaultPlaybackRate = v;
    this.el.playbackRate = v;
    return v;
  }
  destroy() {
    this.el.pause();
    this.el.removeAttribute('src');
    this.el.load();
    if (this.url) URL.revokeObjectURL(this.url);
  }
}

let ytApiPromise;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytApiPromise) return ytApiPromise;
  ytApiPromise = new Promise((res, rej) => {
    window.onYouTubeIframeAPIReady = () => res(window.YT);
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { ytApiPromise = null; rej(new Error('Could not reach YouTube — are you offline?')); };
    document.head.appendChild(s);
  });
  return ytApiPromise;
}

const YT_ERRORS = {
  2: 'That video ID looks invalid.',
  5: 'This video can’t be played in an embedded player.',
  100: 'Video not found (removed or private).',
  101: 'The owner doesn’t allow this video to be embedded.',
  150: 'The owner doesn’t allow this video to be embedded.',
};

class YouTubeEngine {
  kind = 'yt';
  minRate = 0.25;
  onRateChange = null;
  onError = null;
  async load(id, start = 0) {
    const YT = await loadYouTubeApi();
    const wrap = $('#ytWrap');
    wrap.hidden = false;
    wrap.innerHTML = '<div id="ytPlayer"></div>';
    let ready = false;
    await new Promise((res, rej) => {
      this.p = new YT.Player('ytPlayer', {
        videoId: id,
        playerVars: { playsinline: 1, rel: 0, start: Math.floor(start), enablejsapi: 1 },
        events: {
          onReady: () => { ready = true; res(); },
          onError: (e) => {
            const msg = YT_ERRORS[e.data] || `YouTube error ${e.data}`;
            if (!ready) rej(new Error(msg)); else this.onError?.(msg);
          },
          onPlaybackRateChange: (e) => this.onRateChange?.(e.data),
        },
      });
    });
  }
  play() { this.p.playVideo(); }
  pause() { this.p.pauseVideo(); }
  get playing() {
    const s = this.p?.getPlayerState?.();
    return s === 1 || s === 3;
  }
  time() { return this.p?.getCurrentTime?.() || 0; }
  seek(t) { this.p.seekTo(t, true); }
  duration() { return this.p?.getDuration?.() || 0; }
  title() { return this.p?.getVideoData?.().title || ''; }
  setRate(r) {
    // YouTube rounds unsupported values toward 1×; report the rate it really uses.
    this.p.setPlaybackRate(Math.max(this.minRate, r));
    return this.p.getPlaybackRate?.() || r;
  }
  destroy() {
    try { this.p?.destroy(); } catch {}
    const wrap = $('#ytWrap');
    wrap.innerHTML = '';
    wrap.hidden = true;
  }
}

/* ---------- state ---------- */

const state = {
  engine: null,
  key: null,          // storage key for the current track
  title: '',
  duration: 0,
  a: null,
  b: null,
  loopOn: true,
  gap: 0,
  speed: 100,         // requested %
  actualRate: 1,      // rate the engine is really using
  baseBpm: null,
  audio: null,        // { channels, sampleRate } for files
  peaks: null,        // { min, max, binsPerSec }
  view: [0, 1],
  loops: 0,
  waiting: false,     // in lead-in pause
  trainer: { on: false, count: 0 },
};

const audioEl = $('#audio');
const fileEngine = new FileEngine(audioEl);
const ytEngine = new YouTubeEngine();
let audioCtx;

/* ---------- loading sources ---------- */

async function openFile(file) {
  if (!file) return;
  if (file.type && !file.type.startsWith('audio/') && !/\.(mp3|m4a|wav|ogg|flac|aac)$/i.test(file.name)) {
    toast('Please choose an audio file (MP3, M4A, WAV…)');
    return;
  }
  resetTrack();
  state.engine = fileEngine;
  state.key = `file:${file.name}:${file.size}`;
  state.title = file.name.replace(/\.[^.]+$/, '');
  showPlayer();
  $('#timelineBusy').hidden = false;
  try {
    await fileEngine.load(file);
  } catch (e) {
    toast(e.message);
    $('#timelineBusy').hidden = true;
    return;
  }
  onTrackReady();

  // Decode for waveform + tempo detection.
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const buf = await audioCtx.decodeAudioData(await file.arrayBuffer());
    if (state.engine !== fileEngine || state.key !== `file:${file.name}:${file.size}`) return;
    const channels = [];
    for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(buf.getChannelData(c));
    state.audio = { channels, sampleRate: buf.sampleRate };
    state.peaks = computePeaks(channels, buf.sampleRate);
    timeline.dirty = true;
    if (state.baseBpm == null) runDetect(false);
  } catch {
    toast('Couldn’t read the waveform, but playback still works.');
  } finally {
    $('#timelineBusy').hidden = true;
    updateTempoUI();
  }
}

async function openYouTube(input) {
  const parsed = parseYouTubeId(input);
  if (!parsed) { toast('That doesn’t look like a YouTube link.'); return; }
  resetTrack();
  state.engine = ytEngine;
  state.key = `yt:${parsed.id}`;
  state.title = 'YouTube video';
  showPlayer();
  ytEngine.onRateChange = (r) => { state.actualRate = r; updateSpeedUI(); };
  ytEngine.onError = (msg) => toast(msg, 4000);
  try {
    await ytEngine.load(parsed.id, parsed.start);
  } catch (e) {
    toast(e.message, 4000);
    return;
  }
  state.title = ytEngine.title() || state.title;
  addRecentYouTube(parsed.id, state.title);
  onTrackReady();
}

function resetTrack() {
  state.engine?.pause();
  if (state.engine === fileEngine) fileEngine.destroy();
  if (state.engine === ytEngine) ytEngine.destroy();
  stopTrainer(true);
  Object.assign(state, {
    engine: null, key: null, duration: 0, a: null, b: null, audio: null, peaks: null,
    baseBpm: null, view: [0, 1], loops: 0, waiting: false, actualRate: 1,
  });
  clearTimeout(gapTimer);
  $('#bpmNote').textContent = '';
}

function showPlayer() {
  $('#playerCard').hidden = false;
  $('#controls').hidden = false;
  $('#trackTitle').textContent = state.title;
  timeline.resize();
}

function onTrackReady() {
  state.duration = state.engine.duration();
  state.view = [0, state.duration || 1];
  $('#trackTitle').textContent = state.title;
  $('#durTime').textContent = fmt(state.duration, 0);
  const saved = store.get(`meta:${state.key}`, {});
  if (saved.bpm) state.baseBpm = saved.bpm;
  applySpeedLimits();
  const before = state.speed;
  setSpeed(state.speed);
  if (state.speed !== before) toast(`YouTube can’t play at ${before}% — speed set to ${state.speed}%.`, 3500);
  renderSaved();
  updateLoopUI();
  updateTempoUI();
  timeline.dirty = true;
  $('#detectBtn').disabled = state.engine.kind !== 'file';
}

/* ---------- waveform ---------- */

function computePeaks(channels, sr) {
  const binsPerSec = 200;
  const binSize = Math.max(1, Math.floor(sr / binsPerSec));
  const n = Math.ceil(channels[0].length / binSize);
  const min = new Float32Array(n), max = new Float32Array(n);
  const nch = channels.length;
  for (let i = 0; i < n; i++) {
    let lo = 1, hi = -1;
    const end = Math.min(channels[0].length, (i + 1) * binSize);
    for (let j = i * binSize; j < end; j++) {
      let v = 0;
      for (let c = 0; c < nch; c++) v += channels[c][j];
      v /= nch;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[i] = lo; max[i] = hi;
  }
  return { min, max, binsPerSec: sr / binSize };
}

/* ---------- timeline canvas ---------- */

const timeline = {
  canvas: $('#timeline'),
  base: document.createElement('canvas'),
  w: 0, h: 0, dpr: 1,
  dirty: true,
  drag: null,
  hover: null,

  resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.h = r.height;
    for (const c of [this.canvas, this.base]) {
      c.width = Math.round(r.width * this.dpr);
      c.height = Math.round(r.height * this.dpr);
    }
    this.dirty = true;
  },

  tToX(t) { const [v0, v1] = state.view; return ((t - v0) / (v1 - v0)) * this.w; },
  xToT(x) { const [v0, v1] = state.view; return clamp(v0 + (x / this.w) * (v1 - v0), 0, state.duration); },

  drawBase() {
    const ctx = this.base.getContext('2d');
    const { w, h, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const css = getComputedStyle(document.documentElement);
    const [v0, v1] = state.view;
    const mid = h / 2 + 8;

    // time grid
    const span = v1 - v0;
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    const step = steps.find((s) => (s / span) * w >= 70) || 600;
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = css.getPropertyValue('--muted');
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    for (let t = Math.ceil(v0 / step) * step; t <= v1; t += step) {
      const x = Math.round(this.tToX(t)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 14); ctx.lineTo(x, h); ctx.stroke();
      ctx.fillText(fmt(t, step < 1 ? 2 : 0), x + 3, 11);
    }

    if (state.peaks) {
      const { min, max, binsPerSec } = state.peaks;
      const amp = (h - 22) / 2;
      ctx.fillStyle = css.getPropertyValue('--wave');
      for (let x = 0; x < w; x++) {
        const t0 = v0 + (x / w) * span, t1 = v0 + ((x + 1) / w) * span;
        let i0 = Math.floor(t0 * binsPerSec), i1 = Math.max(i0 + 1, Math.floor(t1 * binsPerSec));
        let lo = 0, hi = 0;
        for (let i = i0; i < i1 && i < min.length; i++) {
          if (min[i] < lo) lo = min[i];
          if (max[i] > hi) hi = max[i];
        }
        const y0 = mid - hi * amp, y1 = mid - lo * amp;
        ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
      }
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      ctx.fillRect(0, mid - 1, w, 2);
    }
    this.dirty = false;
  },

  draw() {
    if (!this.w) return;
    if (this.dirty) this.drawBase();
    const ctx = this.canvas.getContext('2d');
    const { w, h, dpr } = this;
    const css = getComputedStyle(document.documentElement);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.drawImage(this.base, 0, 0);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { a, b } = state;
    if (a != null && b != null) {
      const xa = this.tToX(a), xb = this.tToX(b);
      ctx.fillStyle = state.loopOn ? 'rgba(242,169,59,0.16)' : 'rgba(255,255,255,0.06)';
      ctx.fillRect(xa, 14, xb - xa, h - 14);
    }
    for (const [t, color, label] of [[a, '--a', 'A'], [b, '--b', 'B']]) {
      if (t == null) continue;
      const x = this.tToX(t);
      if (x < -20 || x > w + 20) continue;
      ctx.fillStyle = css.getPropertyValue(color);
      ctx.fillRect(x - 1, 14, 2, h - 14);
      ctx.beginPath();
      ctx.roundRect(label === 'A' ? x : x - 16, 14, 16, 16, 3);
      ctx.fill();
      ctx.fillStyle = '#111';
      ctx.font = 'bold 11px system-ui, sans-serif';
      ctx.fillText(label, label === 'A' ? x + 4.5 : x - 11.5, 26);
    }

    if (state.engine) {
      const x = this.tToX(state.engine.time());
      ctx.fillStyle = '#fff';
      ctx.fillRect(x - 1, 14, 2, h - 14);
    }
  },

  handleAt(x) {
    const near = (t) => t != null && Math.abs(this.tToX(t) - x) < 12;
    if (near(state.b)) return 'b';
    if (near(state.a)) return 'a';
    return null;
  },
};

new ResizeObserver(() => timeline.resize()).observe(timeline.canvas);

timeline.canvas.addEventListener('pointerdown', (e) => {
  if (!state.engine) return;
  const x = e.offsetX;
  const handle = timeline.handleAt(x);
  timeline.canvas.setPointerCapture(e.pointerId);
  timeline.drag = handle ? { kind: handle } : { kind: 'new', x0: x, t0: timeline.xToT(x), moved: false };
});
timeline.canvas.addEventListener('pointermove', (e) => {
  const d = timeline.drag;
  const x = e.offsetX;
  if (!d) {
    timeline.canvas.style.cursor = timeline.handleAt(x) ? 'ew-resize' : 'crosshair';
    return;
  }
  const t = timeline.xToT(x);
  if (d.kind === 'a') state.a = Math.min(t, (state.b ?? Infinity) - 0.05);
  else if (d.kind === 'b') state.b = Math.max(t, (state.a ?? -Infinity) + 0.05);
  else if (Math.abs(x - d.x0) > 4) {
    d.moved = true;
    state.a = Math.min(d.t0, t);
    state.b = Math.max(d.t0, t);
  }
  updateLoopUI(false);
});
const endDrag = () => {
  const d = timeline.drag;
  timeline.drag = null;
  if (!d) return;
  if (d.kind === 'new' && !d.moved) seek(d.t0);
  else {
    if (d.kind === 'new' && !state.loopOn) { state.loopOn = true; $('#loopOn').checked = true; }
    // start the new loop from A, unless the playhead is already inside it
    const t = state.engine.time();
    if (d.kind === 'new' || t > state.b || t < state.a) seek(state.a);
    updateLoopUI();
  }
};
timeline.canvas.addEventListener('pointerup', endDrag);
timeline.canvas.addEventListener('pointercancel', endDrag);

timeline.canvas.addEventListener('wheel', (e) => {
  if (!state.duration) return;
  e.preventDefault();
  const [v0, v1] = state.view;
  const span = v1 - v0;
  if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
    setView(v0 + (e.deltaX / timeline.w) * span, v1 + (e.deltaX / timeline.w) * span);
    return;
  }
  const t = timeline.xToT(e.offsetX);
  const k = Math.exp(e.deltaY * 0.0015);
  const ns = clamp(span * k, 0.5, state.duration);
  const f = (t - v0) / span;
  setView(t - f * ns, t - f * ns + ns);
}, { passive: false });

function setView(v0, v1) {
  const span = Math.min(v1 - v0, state.duration);
  v0 = clamp(v0, 0, state.duration - span);
  state.view = [v0, v0 + span];
  timeline.dirty = true;
}
function zoomToLoop() {
  if (state.a == null || state.b == null) { toast('Set a loop first'); return; }
  const pad = Math.max(0.3, (state.b - state.a) * 0.1);
  setView(state.a - pad, state.b + pad);
}
$('#zoomLoop').onclick = zoomToLoop;
$('#zoomOut').onclick = () => setView(0, state.duration);

/* ---------- transport ---------- */

function seek(t) {
  if (!state.engine) return;
  clearTimeout(gapTimer);
  state.waiting = false;
  state.engine.seek(clamp(t, 0, state.duration));
}

function togglePlay() {
  const e = state.engine;
  if (!e) return;
  if (state.waiting) { clearTimeout(gapTimer); state.waiting = false; updatePlayBtn(false); return; }
  if (e.playing) e.pause();
  else {
    if (loopValid() && state.loopOn && e.time() >= state.b - 0.02) e.seek(state.a);
    Promise.resolve(e.play()).catch(() => {});
  }
}

function updatePlayBtn(playing) {
  $('#playBtn').textContent = playing ? '❚❚ Pause' : '▶ Play';
}

$('#playBtn').onclick = togglePlay;
$('#backBtn').onclick = () => seek(state.engine.time() - 5);
$('#fwdBtn').onclick = () => seek(state.engine.time() + 5);
$('#toABtn').onclick = () => seek(state.a ?? 0);

audioEl.addEventListener('ended', () => {
  if (state.loopOn && loopValid()) wrapLoop();
});

/* ---------- loop ---------- */

const loopValid = () => state.a != null && state.b != null && state.b - state.a >= 0.05;
let gapTimer;
let lastWrap = 0;

function wrapLoop() {
  const e = state.engine;
  // YouTube reports the old position for a moment after seeking; don't double-wrap.
  const now = performance.now();
  if (now - lastWrap < 250) return;
  lastWrap = now;
  state.loops++;
  trainerTick();
  if (state.gap > 0) {
    e.pause();
    e.seek(state.a);
    state.waiting = true;
    updatePlayBtn(true);
    gapTimer = setTimeout(() => {
      state.waiting = false;
      Promise.resolve(e.play()).catch(() => {});
    }, state.gap * 1000);
  } else {
    e.seek(state.a);
    if (!e.playing) Promise.resolve(e.play()).catch(() => {});
  }
}

function setPoint(which, t) {
  if (t == null || !isFinite(t)) return;
  t = clamp(t, 0, state.duration);
  state[which] = t;
  // keep A before B; drop the other point if the new one crosses it
  if (state.a != null && state.b != null && state.b - state.a < 0.05) {
    state[which === 'a' ? 'b' : 'a'] = null;
  }
  updateLoopUI();
}

function updateLoopUI(save = true) {
  const aIn = $('#aInput'), bIn = $('#bInput');
  if (document.activeElement !== aIn) aIn.value = state.a == null ? '' : fmt(state.a, 2);
  if (document.activeElement !== bIn) bIn.value = state.b == null ? '' : fmt(state.b, 2);
  if (loopValid()) {
    const len = state.b - state.a;
    let txt = `Loop length ${len.toFixed(2)} s`;
    if (state.baseBpm) txt += ` · ≈${((len * state.baseBpm) / 60).toFixed(1)} beats`;
    $('#loopLen').textContent = txt;
  } else {
    $('#loopLen').textContent = state.a != null ? 'Now set B' : state.b != null ? 'Now set A' : 'No loop set';
  }
  if (save && state.key) store.set(`last:${state.key}`, { a: state.a, b: state.b });
}

$('#setA').onclick = () => setPoint('a', state.engine?.time());
$('#setB').onclick = () => setPoint('b', state.engine?.time());
$('#clearLoop').onclick = () => { state.a = state.b = null; updateLoopUI(); };
$('#loopOn').onchange = (e) => { state.loopOn = e.target.checked; };
$('#gapSel').onchange = (e) => { state.gap = +e.target.value; };
for (const [id, which] of [['#aInput', 'a'], ['#bInput', 'b']]) {
  $(id).addEventListener('change', (e) => {
    const t = parseTime(e.target.value);
    if (t === null) { state[which] = null; updateLoopUI(); return; }
    if (isNaN(t)) { toast('Use m:ss.xx, e.g. 1:23.50'); updateLoopUI(false); return; }
    setPoint(which, t);
  });
}
$$('[data-nudge]').forEach((btn) => {
  btn.onclick = () => {
    const w = btn.dataset.nudge;
    if (state[w] == null) return;
    setPoint(w, state[w] + +btn.dataset.d);
    if (w === 'a') seek(state.a);
  };
});

/* saved loops */

function savedLoops() { return store.get(`loops:${state.key}`, []); }
function renderSaved() {
  const list = $('#savedList');
  list.innerHTML = '';
  for (const [i, l] of savedLoops().entries()) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.title = `${fmt(l.a, 2)} – ${fmt(l.b, 2)} at ${l.speed}%`;
    chip.innerHTML = `<span class="lbl"></span><span class="x" aria-label="Delete">×</span>`;
    chip.querySelector('.lbl').textContent = l.name;
    chip.onclick = (e) => {
      if (e.target.classList.contains('x')) {
        const all = savedLoops(); all.splice(i, 1);
        store.set(`loops:${state.key}`, all);
        renderSaved();
        return;
      }
      state.a = l.a; state.b = l.b;
      state.loopOn = true; $('#loopOn').checked = true;
      setSpeed(l.speed);
      updateLoopUI();
      seek(l.a);
    };
    list.appendChild(chip);
  }
  // Restore the last loop for this track
  if (state.a == null && state.b == null) {
    const last = store.get(`last:${state.key}`, null);
    if (last) { state.a = last.a; state.b = last.b; }
  }
}
$('#saveForm').onsubmit = (e) => {
  e.preventDefault();
  if (!loopValid()) { toast('Set A and B first'); return; }
  const all = savedLoops();
  const name = $('#loopName').value.trim() || `Loop ${all.length + 1} (${fmt(state.a, 0)})`;
  all.push({ name, a: state.a, b: state.b, speed: state.speed });
  store.set(`loops:${state.key}`, all);
  $('#loopName').value = '';
  renderSaved();
  toast(`Saved “${name}”`);
};

/* ---------- speed ---------- */

// YouTube only plays 25–100% in 5% steps; files get the full 0–100% in 0.25% steps.
const SPEED_LIMITS = {
  yt: { min: 25, step: 5 },
  file: { min: 0, step: 0.25 },
};
const speedLimits = () => SPEED_LIMITS[state.engine?.kind] || SPEED_LIMITS.file;

function applySpeedLimits() {
  const { min, step } = speedLimits();
  for (const el of [$('#speedRange'), $('#speedNum')]) {
    el.min = min;
    el.step = step;
  }
  // Fine-step buttons can't move a 5%-step slider.
  $$('[data-sd]').forEach((b) => (b.disabled = Math.abs(+b.dataset.sd) < step));
}

function setSpeed(pct) {
  const { min, step } = speedLimits();
  pct = Math.round(clamp(+pct || 0, min, 100) / step) * step;
  state.speed = pct;
  if (state.engine) {
    state.actualRate = state.engine.setRate(pct / 100);
  }
  updateSpeedUI();
}

function updateSpeedUI() {
  const pct = state.speed;
  $('#speedRange').value = pct;
  if (document.activeElement !== $('#speedNum')) $('#speedNum').value = pct;
  $('#speedReadout').textContent = `${+pct.toFixed(2)}%`;
  const note = $('#speedNote');
  note.classList.remove('warn');
  note.textContent = '';
  const e = state.engine;
  if (e) {
    const actual = state.actualRate * 100;
    if (e.kind === 'yt') {
      note.classList.add('warn');
      note.textContent = 'YouTube limits speed to 25–100% in 5% steps. Load an MP3 for 0.25% steps down to 0%.';
      if (Math.abs(actual - pct) > 0.01) note.textContent += ` Currently playing at ${+actual.toFixed(2)}%.`;
    } else if (Math.abs(actual - pct) > 0.01) {
      note.classList.add('warn');
      note.textContent = `Browsers can’t play slower than ${e.minRate * 100}% — playing at ${+actual.toFixed(2)}%.`;
    } else if (pct < 100) {
      note.textContent = 'Pitch is preserved while slowed down.';
    }
  }
  updateTempoUI();
}

$('#speedRange').oninput = (e) => setSpeed(e.target.value);
$('#speedNum').onchange = (e) => setSpeed(e.target.value);
$$('[data-sd]').forEach((b) => (b.onclick = () => setSpeed(state.speed + +b.dataset.sd)));
$$('[data-sp]').forEach((b) => (b.onclick = () => setSpeed(+b.dataset.sp)));

/* ---------- tempo ---------- */

function setBaseBpm(bpm, note) {
  state.baseBpm = bpm && isFinite(bpm) ? Math.round(bpm * 10) / 10 : null;
  if (state.key) store.set(`meta:${state.key}`, { bpm: state.baseBpm });
  if (note !== undefined) $('#bpmNote').textContent = note;
  updateTempoUI();
  updateLoopUI(false);
}

function updateTempoUI() {
  const inp = $('#bpmBase');
  if (document.activeElement !== inp) inp.value = state.baseBpm ?? '';
  $('#bpmNow').textContent = state.baseBpm ? (state.baseBpm * state.actualRate).toFixed(1) : '—';
}

function runDetect(useLoop = true) {
  if (!state.audio) { toast('Still reading the audio…'); return; }
  const inLoop = useLoop && loopValid();
  const { channels, sampleRate } = state.audio;
  $('#bpmNote').textContent = 'Detecting…';
  setTimeout(() => {
    const res = inLoop
      ? detectBPM(channels, sampleRate, state.a, state.b)
      : detectBPM(channels, sampleRate);
    if (!res) {
      $('#bpmNote').textContent = inLoop ? 'Loop too short to detect — make it at least 3 s, or tap along.' : 'Couldn’t find a steady beat. Try tapping along.';
      return;
    }
    const sure = res.confidence > 0.55 ? '' : ' (low confidence — check with tap tempo, or use ½ / ×2)';
    setBaseBpm(res.bpm, `Detected ${res.bpm} BPM ${inLoop ? 'in the loop' : 'for the track'}${sure}.`);
  }, 30);
}

$('#detectBtn').onclick = () => runDetect(true);
$('#bpmBase').onchange = (e) => setBaseBpm(parseFloat(e.target.value), '');
$('#bpmHalf').onclick = () => state.baseBpm && setBaseBpm(state.baseBpm / 2);
$('#bpmDouble').onclick = () => state.baseBpm && setBaseBpm(state.baseBpm * 2);

let taps = [];
function tap() {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
  taps.push(now);
  if (taps.length > 9) taps.shift();
  const btn = $('#tapBtn');
  btn.animate([{ transform: 'scale(0.96)' }, { transform: 'scale(1)' }], 120);
  if (taps.length < 3) { $('#bpmNote').textContent = `Keep tapping… (${taps.length})`; return; }
  const intervals = taps.slice(1).map((t, i) => t - taps[i]);
  const avg = intervals.reduce((s, v) => s + v, 0) / intervals.length;
  const heard = 60000 / avg;
  // Taps follow what you hear, so convert back to the original tempo.
  setBaseBpm(heard / state.actualRate, `Tapped ${heard.toFixed(1)} BPM at ${+(state.actualRate * 100).toFixed(2)}% speed (${taps.length} taps).`);
}
$('#tapBtn').onclick = tap;

$('#targetForm').onsubmit = (e) => {
  e.preventDefault();
  const target = parseFloat($('#bpmTarget').value);
  if (!state.baseBpm) { toast('Detect or tap the original tempo first'); return; }
  if (!(target > 0)) return;
  const pct = (target / state.baseBpm) * 100;
  if (pct > 100) toast(`That’s faster than the original (${state.baseBpm} BPM) — capped at 100%.`);
  setSpeed(pct);
};

/* ---------- speed trainer ---------- */

function startTrainer() {
  if (!loopValid()) { toast('Set a loop first — the trainer speeds up each time it repeats.'); return; }
  const start = clamp(+$('#trStart').value, 1, 100);
  state.trainer = { on: true, count: 0 };
  state.loopOn = true; $('#loopOn').checked = true;
  setSpeed(start);
  seek(state.a);
  if (!state.engine.playing) Promise.resolve(state.engine.play()).catch(() => {});
  updateTrainerUI();
}
function stopTrainer(silent) {
  state.trainer.on = false;
  updateTrainerUI();
  if (!silent) toast('Trainer stopped');
}
function trainerTick() {
  const tr = state.trainer;
  if (!tr.on) return;
  tr.count++;
  const every = Math.max(1, Math.round(+$('#trEvery').value));
  const step = Math.max(speedLimits().step, +$('#trStep').value);
  const max = clamp(+$('#trMax').value, 1, 100);
  if (tr.count % every === 0) {
    const prev = state.speed;
    if (prev < max) setSpeed(Math.min(max, prev + step));
    // Done once the speed can't go any higher (YouTube may round the max down).
    if (state.speed === prev) {
      stopTrainer(true);
      toast(`🎸 You reached ${state.speed}%! Trainer finished.`, 4000);
      return;
    }
    toast(`Speed up → ${state.speed}%`, 1500);
  }
  updateTrainerUI();
}
function updateTrainerUI() {
  const tr = state.trainer;
  const badge = $('#trainerBadge');
  badge.textContent = tr.on ? 'Running' : 'Off';
  badge.classList.toggle('on', tr.on);
  $('#trToggle').textContent = tr.on ? 'Stop trainer' : 'Start trainer';
  if (tr.on) {
    const every = Math.max(1, Math.round(+$('#trEvery').value));
    const left = every - (tr.count % every);
    $('#trStatus').textContent = `${tr.count} loops played · next speed-up in ${left} loop${left === 1 ? '' : 's'}`;
  } else $('#trStatus').textContent = '';
}
$('#trToggle').onclick = () => (state.trainer.on ? stopTrainer() : startTrainer());

/* ---------- main tick ---------- */

let wasPlaying = false;
function tick() {
  const e = state.engine;
  if (e) {
    if (!state.duration || (e.kind === 'yt' && Math.abs(e.duration() - state.duration) > 0.5)) {
      const d = e.duration();
      if (d && d !== state.duration) {
        state.duration = d;
        state.view = [0, d];
        $('#durTime').textContent = fmt(d, 0);
        timeline.dirty = true;
      }
    }
    const t = e.time();
    const playing = e.playing;
    if (playing && state.loopOn && loopValid() && t >= state.b) wrapLoop();
    $('#curTime').textContent = fmt(t, 1);
    if (playing !== wasPlaying && !state.waiting) { updatePlayBtn(playing); wasPlaying = playing; }

    // Follow the playhead when zoomed in.
    const [v0, v1] = state.view;
    if (playing && !timeline.drag && (t > v1 || t < v0) && v1 - v0 < state.duration - 0.01) {
      setView(t - (v1 - v0) * 0.05, t + (v1 - v0) * 0.95);
    }
  }
  timeline.draw();
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

/* ---------- source UI ---------- */

$$('.tab').forEach((tab) => {
  tab.onclick = () => {
    $$('.tab').forEach((t) => t.classList.toggle('active', t === tab));
    $('#tab-file').hidden = tab.dataset.tab !== 'file';
    $('#tab-yt').hidden = tab.dataset.tab !== 'yt';
  };
});

$('#fileInput').onchange = (e) => { openFile(e.target.files[0]); e.target.value = ''; };
const drop = $('#drop');
['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
drop.addEventListener('drop', (e) => { e.preventDefault(); openFile(e.dataTransfer.files[0]); });
// Allow dropping anywhere on the page
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer.files[0]) openFile(e.dataTransfer.files[0]);
});

$('#ytForm').onsubmit = (e) => { e.preventDefault(); openYouTube($('#ytUrl').value); };

function addRecentYouTube(id, title) {
  const recent = store.get('ytRecent', []).filter((r) => r.id !== id);
  recent.unshift({ id, title });
  store.set('ytRecent', recent.slice(0, 8));
  renderRecent();
}
function renderRecent() {
  const box = $('#ytRecent');
  box.innerHTML = '';
  for (const r of store.get('ytRecent', [])) {
    const c = document.createElement('button');
    c.className = 'chip';
    c.innerHTML = '<span class="lbl"></span>';
    c.querySelector('.lbl').textContent = r.title;
    c.title = r.title;
    c.onclick = () => { $('#ytUrl').value = `https://youtu.be/${r.id}`; openYouTube(r.id); };
    box.appendChild(c);
  }
}
renderRecent();

// Accept ?v=<youtube url or id> (e.g. from the share target / bookmarks)
const qp = new URLSearchParams(location.search);
const shared = qp.get('v') || qp.get('url') || qp.get('text');
if (shared) {
  $$('.tab')[1].click();
  $('#ytUrl').value = shared;
  openYouTube(shared);
}

/* ---------- keyboard ---------- */

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || e.ctrlKey || e.metaKey || e.altKey) return;
  if (!state.engine) return;
  const k = e.key.toLowerCase();
  const handled = {
    ' ': togglePlay,
    a: () => $('#setA').click(),
    b: () => $('#setB').click(),
    l: () => { $('#loopOn').click(); toast(`Loop ${state.loopOn ? 'on' : 'off'}`, 1000); },
    t: tap,
    z: zoomToLoop,
    x: () => setView(0, state.duration),
    home: () => seek(state.a ?? 0),
    arrowleft: () => seek(state.engine.time() - (e.shiftKey ? 1 : 5)),
    arrowright: () => seek(state.engine.time() + (e.shiftKey ? 1 : 5)),
    arrowup: () => setSpeed(state.speed + Math.max(speedLimits().step, e.shiftKey ? 0.25 : 1)),
    arrowdown: () => setSpeed(state.speed - Math.max(speedLimits().step, e.shiftKey ? 0.25 : 1)),
  }[k];
  if (handled) {
    e.preventDefault();
    if (e.target.tagName === 'BUTTON' && k === ' ') e.target.blur();
    handled();
  }
});

/* ---------- PWA ---------- */

let deferredPrompt;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  $('#installBtn').hidden = false;
});
$('#installBtn').onclick = async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  $('#installBtn').hidden = true;
};
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

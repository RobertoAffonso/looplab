// Tempo detection from decoded PCM.
// 1. Build an onset-strength envelope (rises in low-band + high-band energy).
// 2. Autocorrelate it.
// 3. Score candidate tempos with a harmonic comb over the autocorrelation,
//    weighted by a mild prior centred on 120 BPM to settle half/double ambiguity.

const FPS = 200;            // envelope frames per second
const MAX_SECONDS = 120;    // analyse at most this much audio
const MIN_BPM = 50;
const MAX_BPM = 220;

/**
 * @param {Float32Array[]} channels  decoded channel data
 * @param {number} sampleRate
 * @param {number} [start]  seconds
 * @param {number} [end]    seconds
 * @returns {{bpm:number, confidence:number} | null}
 */
export function detectBPM(channels, sampleRate, start = 0, end = Infinity) {
  const total = channels[0].length;
  let s0 = Math.max(0, Math.floor(start * sampleRate));
  let s1 = Math.min(total, Math.floor(end * sampleRate));
  if (s1 - s0 < sampleRate * 3) return null;

  // Whole-track analysis: use the middle chunk, where the groove usually is.
  const maxLen = MAX_SECONDS * sampleRate;
  if (s1 - s0 > maxLen) {
    const mid = (s0 + s1) / 2;
    s0 = Math.floor(mid - maxLen / 2);
    s1 = s0 + maxLen;
  }

  const hop = Math.max(1, Math.round(sampleRate / FPS));
  const fps = sampleRate / hop;
  const n = Math.floor((s1 - s0) / hop);
  const eLo = new Float32Array(n);
  const eHi = new Float32Array(n);

  const aLo = Math.exp((-2 * Math.PI * 150) / sampleRate); // one-pole low-pass ~150 Hz
  const nch = channels.length;
  let lo = 0, prev = 0;
  for (let i = 0; i < n; i++) {
    let sLo = 0, sHi = 0;
    const base = s0 + i * hop;
    for (let j = 0; j < hop; j++) {
      let x = 0;
      for (let c = 0; c < nch; c++) x += channels[c][base + j];
      x /= nch;
      lo = (1 - aLo) * x + aLo * lo;
      const hi = x - prev; // first difference ~ high-pass
      prev = x;
      sLo += lo * lo;
      sHi += hi * hi;
    }
    eLo[i] = sLo / hop;
    eHi[i] = sHi / hop;
  }

  const onset = new Float32Array(n);
  addFlux(eLo, onset);
  addFlux(eHi, onset);

  // Remove slowly varying trend and keep only peaks.
  const win = Math.round(fps * 0.25);
  const smooth = movingAverage(onset, win);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    onset[i] = Math.max(0, onset[i] - smooth[i]);
    mean += onset[i];
  }
  mean /= n;
  for (let i = 0; i < n; i++) onset[i] -= mean;

  // Autocorrelation up to 4 beats of the slowest tempo (bounded by half the window).
  const maxLag = Math.min(Math.ceil((4 * 60 * fps) / MIN_BPM), Math.floor(n / 2));
  const ac = new Float32Array(maxLag + 2);
  for (let lag = 1; lag <= maxLag + 1 && lag < n; lag++) {
    let s = 0;
    for (let i = 0, m = n - lag; i < m; i++) s += onset[i] * onset[i + lag];
    ac[lag] = s / (n - lag);
  }
  const acAt = (l) => {
    const i = Math.floor(l), f = l - i;
    return ac[i] * (1 - f) + ac[i + 1] * f;
  };

  const score = (bpm) => {
    const lag = (60 * fps) / bpm;
    let s = 0, w = 0;
    for (let k = 1; k <= 4; k++) {
      if (k * lag > maxLag) break;
      const wk = 1 / k;
      s += acAt(k * lag) * wk;
      w += wk;
    }
    if (!w) return -Infinity;
    const prior = Math.exp(-0.5 * Math.log2(bpm / 120) ** 2);
    return (s / w) * prior;
  };

  let best = -Infinity, bestBpm = 0;
  const all = [];
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += 0.1) {
    const sc = score(bpm);
    all.push(sc);
    if (sc > best) { best = sc; bestBpm = bpm; }
  }
  if (!isFinite(best) || best <= 0) return null;

  // Fine refinement.
  for (let bpm = bestBpm - 0.15; bpm <= bestBpm + 0.15; bpm += 0.01) {
    const sc = score(bpm);
    if (sc > best) { best = sc; bestBpm = bpm; }
  }

  const finite = all.filter(isFinite).sort((a, b) => a - b);
  const median = finite[Math.floor(finite.length / 2)];
  const spread = finite[finite.length - 1] - median;
  const confidence = spread > 0 ? Math.min(1, (best - median) / spread) : 0;

  return { bpm: Math.round(bestBpm * 10) / 10, confidence };
}

function addFlux(energy, out) {
  let m = 0;
  for (let i = 0; i < energy.length; i++) m += energy[i];
  m = m / energy.length || 1e-12;
  let prev = Math.log1p((10 * energy[0]) / m);
  for (let i = 1; i < energy.length; i++) {
    const v = Math.log1p((10 * energy[i]) / m);
    out[i] += Math.max(0, v - prev);
    prev = v;
  }
}

function movingAverage(x, half) {
  const n = x.length, out = new Float32Array(n);
  let sum = 0, lo = 0, hi = -1;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - half), b = Math.min(n - 1, i + half);
    while (hi < b) sum += x[++hi];
    while (lo < a) sum -= x[lo++];
    out[i] = sum / (hi - lo + 1);
  }
  return out;
}

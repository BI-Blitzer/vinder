// Turns microphone samples into single-word commands. No browser APIs in here,
// so the same code can be measured against recordings outside the extension.
//
// The word model always picks its best guess, so ordinary talking produces
// confident nonsense. Commands are therefore only looked for in short sounds
// with silence on both sides.
(function (root) {
  const SAMPLE_RATE = 44100;
  const HOP = 1024;                 // ~23 ms
  const FFT = 2048;
  const FRAMES = 43;                // the model looks at ~1 s
  const BINS = 232;
  const WINDOW = HOP * (FRAMES - 1) + FFT;

  const MIN_RISE_DB = 12;           // how far above the room noise speech must be
  const MIN_LEVEL_DB = -52;
  const END_HOPS = 11;              // ~255 ms of silence ends a word
  const MIN_WORD_HOPS = 5;
  const MAX_WORD_HOPS = 56;         // ~1.3 s; anything longer is talking
  const KEEP_HOPS = 130;            // ~3 s of history
  const WARM_UP_HOPS = 10;
  const HISS = 0.0006;
  const SAME_WORD = 0.5;            // how alike two ways of saying a taught word must be

  class WordFinder {
    // pauseHops: how much silence must come before a word for it to count
    constructor({ pauseHops = 0 } = {}) {
      this.pauseHops = pauseHops;
      this.sinceSound = Infinity;
      this.hops = [];
      this.levels = [];
      this.zeros = 0;
      this.word = null;             // { length, pause } while sound is going on
      this.quiet = 0;
      this.tooLong = false;         // the last sound went on too long to be one word
    }

    // Feed HOP samples. Returns a WINDOW-long clip when a lone word just ended.
    push(hop) {
      let sum = 0;
      for (let i = 0; i < hop.length; i++) sum += hop[i] * hop[i];
      const db = 10 * Math.log10(sum / hop.length + 1e-10);

      this.hops.push(hop);
      if (this.hops.length > KEEP_HOPS) this.hops.shift();

      const loud = db > Math.max(this.noiseLevel(db) + MIN_RISE_DB, MIN_LEVEL_DB);
      if (loud) {
        if (!this.word) {
          this.word = { length: 0, pause: this.sinceSound };
          this.sinceSound = 0;
        }
        this.word.length += this.quiet + 1;
        this.quiet = 0;
        return null;
      }
      this.sinceSound = this.word ? this.quiet + 1 : this.sinceSound + 1;
      if (!this.word) return null;
      this.quiet++;
      return this.quiet >= END_HOPS ? this.finish() : null;
    }

    // Room noise: the quieter part of the last few seconds
    noiseLevel(db) {
      // Pure zeros are the mic warming up at first; after that, noise suppression
      if (db > -90 || this.levels.length || ++this.zeros > WARM_UP_HOPS) this.levels.push(Math.max(db, -70));
      if (this.levels.length > KEEP_HOPS) this.levels.shift();
      if (!this.levels.length) return -90;
      const sorted = [...this.levels].sort((a, b) => a - b);
      const level = sorted[Math.floor(sorted.length * 0.2)];
      // Until more than a word's worth is heard, it could all be someone speaking
      return this.levels.length < MAX_WORD_HOPS + END_HOPS ? Math.min(level, -45) : level;
    }

    // A command was just accepted, so the next one needn't wait for a pause.
    accepted() {
      if (this.word) this.word.pause = Infinity;
      this.sinceSound = Infinity;
    }

    // End the current sound now (used when the talk key is released).
    finish() {
      const word = this.word;
      const quiet = this.quiet;
      this.word = null;
      this.quiet = 0;
      this.tooLong = !!word && word.length > MAX_WORD_HOPS;
      if (!word || word.length < MIN_WORD_HOPS || this.tooLong) return null;
      if (word.pause < this.pauseHops) return null;
      return this.clip(word.length, quiet);
    }

    // The word centred in a model-sized window, padded with room sound. A word longer
    // than the window loses a little at both ends.
    clip(length, quiet) {
      const hopsNeeded = WINDOW / HOP;
      const end = this.hops.length - quiet + Math.ceil((hopsNeeded - length) / 2);
      const out = new Float32Array(WINDOW);
      for (let i = 0; i < hopsNeeded; i++) {
        let at = end - hopsNeeded + i;
        // Past the end of what we've heard: reuse the silence after the word
        if (at >= this.hops.length) at = this.hops.length - 1 - ((at - this.hops.length) % Math.max(quiet, 1));
        if (at >= 0 && this.hops[at]) out.set(this.hops[at], i * HOP);
      }
      // The model learned from real rooms: total silence around a word confuses it
      for (let i = 0; i < out.length; i++) out[i] += (Math.random() - 0.5) * 2 * HISS;
      return out;
    }
  }

  const blackman = Float32Array.from({ length: FFT }, (_, i) => {
    const x = (2 * Math.PI * i) / FFT;
    return 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x);
  });

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = (-2 * Math.PI) / size;
      for (let k = 0; k < half; k++) {
        const wr = Math.cos(step * k), wi = Math.sin(step * k);
        for (let i = k; i < n; i += size) {
          const j = i + half;
          const xr = re[j] * wr - im[j] * wi;
          const xi = re[j] * wi + im[j] * wr;
          re[j] = re[i] - xr; im[j] = im[i] - xi;
          re[i] += xr; im[i] += xi;
        }
      }
    }
  }

  // Same numbers the model was trained on: Web Audio analyser decibels,
  // normalised to zero mean and unit variance.
  function spectrogram(clip) {
    const out = new Float32Array(FRAMES * BINS);
    for (let f = 0; f < FRAMES; f++) {
      const re = new Float64Array(FFT), im = new Float64Array(FFT);
      for (let i = 0; i < FFT; i++) re[i] = clip[f * HOP + i] * blackman[i];
      fft(re, im);
      for (let b = 0; b < BINS; b++) {
        out[f * BINS + b] = 20 * Math.log10(Math.hypot(re[b], im[b]) / FFT + 1e-7);
      }
    }
    let mean = 0;
    for (const v of out) mean += v;
    mean /= out.length;
    let variance = 0;
    for (const v of out) variance += (v - mean) ** 2;
    const sd = Math.sqrt(variance / out.length) + 1e-7;
    for (let i = 0; i < out.length; i++) out[i] = (out[i] - mean) / sd;
    return out;
  }

  // ---- Taught words: fingerprints compared with ones the user recorded ----

  function unitLength(features) {
    let sum = 0;
    for (const v of features) sum += v * v;
    const length = Math.sqrt(sum) || 1;
    return Float32Array.from(features, v => v / length);
  }

  // 1 = the same sound, 0 = nothing in common
  function similarity(a, b) {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
    return sum;
  }

  // The taught word this sounds most like, or null if none is close enough
  function matchTaught(features, taught) {
    const heard = unitLength(features);
    let best = null;
    for (const [word, examples] of Object.entries(taught)) {
      for (const example of examples) {
        const score = similarity(heard, example);
        if (score >= SAME_WORD && score > (best?.score ?? 0)) best = { word, score };
      }
    }
    return best?.word ?? null;
  }

  // The clip plus the same word in two noisier rooms (hiss, and rumble like a fan),
  // so a word taught in quiet still works in noise
  function withNoise(clip) {
    let loudest = 0;
    for (let at = 0; at < clip.length; at += HOP) loudest = Math.max(loudest, rms(clip.subarray(at, at + HOP)));
    const hiss = clip.map(() => Math.random() - 0.5);
    let drift = 0;
    const rumble = hiss.map(v => (drift = 0.99 * drift + v));
    const mix = (noise, share) => {
      const gain = (loudest * share) / rms(noise);
      return clip.map((v, i) => v + noise[i] * gain);
    };
    return [clip, mix(hiss, 0.06), mix(rumble, 0.08)];
  }

  function rms(samples) {
    let sum = 0;
    for (const v of samples) sum += v * v;
    return Math.sqrt(sum / samples.length);
  }

  // Stored as bytes: fingerprints are never negative, and only their shape matters
  function packWords(taught) {
    return mapWords(taught, (example) => {
      const max = Math.max(...example) || 1;
      return btoa(String.fromCharCode(...example.map(v => Math.round((v / max) * 255))));
    });
  }

  function unpackWords(packed) {
    return mapWords(packed, text => unitLength(Uint8Array.from(atob(text), c => c.charCodeAt(0))));
  }

  function mapWords(words, fn) {
    return Object.fromEntries(Object.entries(words).map(([word, examples]) => [word, examples.map(fn)]));
  }

  root.VoiceCore = {
    SAMPLE_RATE, HOP, FRAMES, BINS, WINDOW, WordFinder, spectrogram, SAME_WORD,
    unitLength, similarity, matchTaught, withNoise, packWords, unpackWords,
  };
})(typeof self !== 'undefined' ? self : globalThis);

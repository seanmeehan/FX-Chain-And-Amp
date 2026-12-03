// Bass pedal DSP, run on the audio thread as AudioWorklet processors.
//
//   "ocd-drive"   - OCD-style MOSFET overdrive with 3-band active EQ and clean blend
//   "bass-fuzz"   - two-stage fuzz with a Big Muff-style tone stack and a clean,
//                   low-passed sub path blended underneath (keeps the low end)
//   "octave-down" - OC-2/POG-style analogue octave divider (-1 and -2 octaves)
//   "pad-reverb"  - "Bloom": ambient pad reverb with octave shimmer, sub, swell
//                   and lo-fi crush (not bass specific, but it shares this file
//                   so the worklet module is still loaded only once)
//
// The clipping stages run at 4x the context sample rate to keep aliasing down.
// Everything here is plain JS with no allocation in process(), so CPU cost per
// pedal is a few percent of one core at most.

const OS = 4; // oversampling factor for the nonlinear stages

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

// RBJ cookbook biquad, transposed direct form II.
class Biquad {
  constructor() {
    this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0;
    this.z1 = 0; this.z2 = 0;
  }
  set(type, fs, f0, q = Math.SQRT1_2, gainDb = 0) {
    const w0 = (2 * Math.PI * Math.min(f0, fs * 0.49)) / fs;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * q);
    const A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    switch (type) {
      case "lowpass":
        b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case "highpass":
        b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case "peaking":
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
        a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; break;
      case "lowshelf": {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) - (A - 1) * cw + s);
        b1 = 2 * A * ((A - 1) - (A + 1) * cw);
        b2 = A * ((A + 1) - (A - 1) * cw - s);
        a0 = (A + 1) + (A - 1) * cw + s;
        a1 = -2 * ((A - 1) + (A + 1) * cw);
        a2 = (A + 1) + (A - 1) * cw - s; break;
      }
      case "highshelf": {
        const s = 2 * Math.sqrt(A) * alpha;
        b0 = A * ((A + 1) + (A - 1) * cw + s);
        b1 = -2 * A * ((A - 1) + (A + 1) * cw);
        b2 = A * ((A + 1) + (A - 1) * cw - s);
        a0 = (A + 1) - (A - 1) * cw + s;
        a1 = 2 * ((A - 1) - (A + 1) * cw);
        a2 = (A + 1) - (A - 1) * cw - s; break;
      }
      default:
        throw new Error("unknown biquad type " + type);
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = a1 / a0; this.a2 = a2 / a0;
    return this;
  }
  tick(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// First-order low-pass (one pole). highpass = x - lp.tick(x).
class OnePole {
  constructor(fs, fc) { this.y = 0; this.setFreq(fs, fc); }
  setFreq(fs, fc) { this.a = 1 - Math.exp((-2 * Math.PI * fc) / fs); }
  tick(x) { this.y += this.a * (x - this.y); return this.y; }
}

// Cascade of biquads.
class Chain {
  constructor(n) { this.f = Array.from({ length: n }, () => new Biquad()); }
  tick(x) { for (let i = 0; i < this.f.length; i++) x = this.f[i].tick(x); return x; }
}

// Butterworth Q values for an 8th-order filter built from 4 biquads.
const BUTTER8_Q = [0.5098, 0.6013, 0.9000, 2.5629];

function butterworth8(type, fs, fc) {
  const c = new Chain(4);
  c.f.forEach((bq, i) => bq.set(type, fs, fc, BUTTER8_Q[i]));
  return c;
}

// 4x oversampler: zero-stuff + 8th-order anti-imaging filter up, then
// 8th-order anti-aliasing filter + decimate down.
class Oversampler {
  constructor(fs) {
    const fsOS = fs * OS;
    const fc = Math.min(fs * 0.42, 20000);
    this.up = butterworth8("lowpass", fsOS, fc);
    this.down = butterworth8("lowpass", fsOS, fc);
  }
  // Runs fn(sample) at the oversampled rate and returns one base-rate sample.
  process(x, fn) {
    let out = 0;
    for (let k = 0; k < OS; k++) {
      const u = this.up.tick(k === 0 ? x * OS : 0);
      out = this.down.tick(fn(u));
    }
    return out;
  }
}

// One-pole parameter smoother (avoids zipper noise on k-rate knobs).
class Smooth {
  constructor(fs, ms, v) { this.v = v; this.a = 1 - Math.exp(-1 / ((ms / 1000) * fs)); }
  tick(target) { this.v += this.a * (target - this.v); return this.v; }
}

const dbToGain = (db) => Math.pow(10, db / 20);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// MOSFET-ish asymmetric soft clipper: unity slope at 0, negative half clips
// a little harder, which adds the even harmonics an OCD is known for.
function mosfetClip(u) {
  return u >= 0 ? Math.tanh(u) : Math.tanh(1.35 * u) / 1.35;
}

// Hard-ish clipper with a rounded knee (silicon diodes to ground).
function diodeClip(u) {
  const a = Math.abs(u);
  return u / Math.pow(1 + a * a * a * a, 0.25);
}

// ---------------------------------------------------------------------------
// OCD-style overdrive
// ---------------------------------------------------------------------------
class OcdDriveProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const k = { automationRate: "k-rate" };
    return [
      { name: "drive", defaultValue: 5, minValue: 0, maxValue: 10, ...k },
      { name: "bass", defaultValue: 0, minValue: -15, maxValue: 15, ...k },
      { name: "mid", defaultValue: 0, minValue: -15, maxValue: 15, ...k },
      { name: "treble", defaultValue: 0, minValue: -15, maxValue: 15, ...k },
      { name: "level", defaultValue: -6, minValue: -40, maxValue: 12, ...k },
      { name: "blend", defaultValue: 1, minValue: 0, maxValue: 1, ...k },
    ];
  }

  constructor() {
    super();
    const fs = sampleRate;
    this.fs = fs;
    this.inHp = new Biquad().set("highpass", fs, 25);
    this.split = new OnePole(fs, 220); // lows get less gain than mids/highs
    this.os = new Oversampler(fs);
    this.dc = new Biquad().set("highpass", fs, 15);
    this.toneLp = new Biquad().set("lowpass", fs, 6000, 0.6);
    this.eqLow = new Biquad();
    this.eqMid = new Biquad();
    this.eqHigh = new Biquad();
    this.eqState = [NaN, NaN, NaN];
    this.gDrive = new Smooth(fs, 20, 1);
    this.gLevel = new Smooth(fs, 20, 0.5);
    this.gBlend = new Smooth(fs, 20, 1);
  }

  updateEq(bass, mid, treble) {
    const s = this.eqState;
    if (s[0] !== bass) this.eqLow.set("lowshelf", this.fs, 100, 0.7, bass);
    if (s[1] !== mid) this.eqMid.set("peaking", this.fs, 650, 0.8, mid);
    if (s[2] !== treble) this.eqHigh.set("highshelf", this.fs, 2500, 0.7, treble);
    this.eqState = [bass, mid, treble];
  }

  process(inputs, outputs, p) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];
    if (!input) { out.fill(0); return true; }

    this.updateEq(p.bass[0], p.mid[0], p.treble[0]);
    // drive 0..10 -> 0..46 dB of gain (OCD range is roughly this)
    const driveTarget = dbToGain(clamp(p.drive[0], 0, 10) * 4.6);
    const levelTarget = dbToGain(p.level[0]);
    const blendTarget = clamp(p.blend[0], 0, 1);

    for (let i = 0; i < out.length; i++) {
      const dry = input[i];
      const g = this.gDrive.tick(driveTarget);
      const x = this.inHp.tick(dry);
      const low = this.split.tick(x);
      const high = x - low;
      const gLow = 1 + (g - 1) * 0.3;
      const pre = gLow * low + g * high;
      let y = this.os.process(pre, mosfetClip);
      y = this.dc.tick(y);
      y = this.toneLp.tick(y);
      y = this.eqHigh.tick(this.eqMid.tick(this.eqLow.tick(y)));
      const b = this.gBlend.tick(blendTarget);
      const lvl = this.gLevel.tick(levelTarget);
      out[i] = b * y * lvl + (1 - b) * dry;
    }
    for (let c = 1; c < output.length; c++) output[c].set(out);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Bass fuzz with clean sub blend
// ---------------------------------------------------------------------------
class BassFuzzProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const k = { automationRate: "k-rate" };
    return [
      { name: "fuzz", defaultValue: 6, minValue: 0, maxValue: 10, ...k },
      { name: "tone", defaultValue: 5, minValue: 0, maxValue: 10, ...k },
      { name: "level", defaultValue: -12, minValue: -40, maxValue: 12, ...k },
      { name: "clean", defaultValue: 0.8, minValue: 0, maxValue: 1.5, ...k },
      { name: "xover", defaultValue: 150, minValue: 60, maxValue: 400, ...k },
      { name: "gate", defaultValue: -70, minValue: -90, maxValue: -30, ...k },
    ];
  }

  constructor() {
    super();
    const fs = sampleRate;
    this.fs = fs;
    this.fsOS = fs * OS;
    this.os = new Oversampler(fs);
    this.inHp = new Biquad().set("highpass", fs, 25);
    // Linkwitz-Riley-ish crossover: 2 cascaded Butterworth sections per side
    this.dryLp = [new Biquad(), new Biquad()];
    this.wetHp = new Biquad();
    this.xoverState = NaN;
    this.coupling = new OnePole(this.fsOS, 90); // inter-stage coupling cap
    this.toneLp = new OnePole(fs, 450);
    this.toneHp = new OnePole(fs, 1100);
    this.dc = new Biquad().set("highpass", fs, 20);
    this.post = new Biquad().set("lowpass", fs, 7000, 0.6);
    this.env = 0;
    this.envAtk = 1 - Math.exp(-1 / (0.001 * fs));
    this.envRel = 1 - Math.exp(-1 / (0.08 * fs));
    this.gateOpen = false;
    this.gGate = new Smooth(fs, 8, 0);
    this.gFuzz = new Smooth(fs, 20, 10);
    this.gLevel = new Smooth(fs, 20, 0.25);
    this.gClean = new Smooth(fs, 20, 0.8);
    this.gTone = new Smooth(fs, 20, 0.5);
    this.stage1 = 1;
    this._s1 = (u) => {
      // stage 1: soft clip, stage 2: diode clip after a coupling cap
      const a = Math.tanh(this.stage1 * u);
      const hp = a - this.coupling.tick(a);
      return diodeClip(6 * hp);
    };
  }

  updateXover(f) {
    if (f === this.xoverState) return;
    this.dryLp[0].set("lowpass", this.fs, f, Math.SQRT1_2);
    this.dryLp[1].set("lowpass", this.fs, f, Math.SQRT1_2);
    this.wetHp.set("highpass", this.fs, f * 0.6, Math.SQRT1_2);
    this.xoverState = f;
  }

  process(inputs, outputs, p) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];
    if (!input) { out.fill(0); return true; }

    this.updateXover(clamp(p.xover[0], 60, 400));
    const fuzzTarget = dbToGain(6 + clamp(p.fuzz[0], 0, 10) * 4); // 6..46 dB
    const levelTarget = dbToGain(p.level[0]);
    const cleanTarget = clamp(p.clean[0], 0, 1.5);
    const toneTarget = clamp(p.tone[0], 0, 10) / 10;
    const thr = dbToGain(p.gate[0]);

    for (let i = 0; i < out.length; i++) {
      const x = this.inHp.tick(input[i]);

      // envelope + gate with 6 dB hysteresis (fuzz path only)
      const ax = Math.abs(x);
      this.env += (ax > this.env ? this.envAtk : this.envRel) * (ax - this.env);
      if (this.gateOpen) { if (this.env < thr * 0.5) this.gateOpen = false; }
      else if (this.env > thr) this.gateOpen = true;
      const gate = this.gGate.tick(this.gateOpen ? 1 : 0);

      // clean sub path
      const sub = this.dryLp[1].tick(this.dryLp[0].tick(x));

      // fuzz path
      this.stage1 = this.gFuzz.tick(fuzzTarget);
      const w = this.wetHp.tick(x) * gate;
      let y = this.os.process(w, this._s1);
      y = this.dc.tick(y);
      // Muff-style tone: crossfade a low-passed and high-passed copy
      const t = this.gTone.tick(toneTarget);
      const lp = this.toneLp.tick(y);
      const hp = y - this.toneHp.tick(y);
      y = this.post.tick((1 - t) * lp + t * hp * 1.4);

      out[i] = y * this.gLevel.tick(levelTarget) + sub * this.gClean.tick(cleanTarget);
    }
    for (let c = 1; c < output.length; c++) output[c].set(out);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Analogue-style octave divider (OC-2 approach): track the fundamental,
// toggle flip-flops on each cycle, and multiply the filtered input by them.
// Zero latency, monophonic, follows your playing dynamics.
// ---------------------------------------------------------------------------
class OctaveDownProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const k = { automationRate: "k-rate" };
    return [
      { name: "dry", defaultValue: 1, minValue: 0, maxValue: 1.5, ...k },
      { name: "oct1", defaultValue: 0.8, minValue: 0, maxValue: 1.5, ...k },
      { name: "oct2", defaultValue: 0, minValue: 0, maxValue: 1.5, ...k },
      { name: "tone", defaultValue: 500, minValue: 150, maxValue: 2000, ...k },
    ];
  }

  constructor() {
    super();
    const fs = sampleRate;
    this.fs = fs;
    this.hp = new Biquad().set("highpass", fs, 28, Math.SQRT1_2);
    // tracking filter: isolate the fundamental (bass range ~30-350 Hz)
    this.track = new Chain(2);
    this.track.f[0].set("lowpass", fs, 320, 0.5412);
    this.track.f[1].set("lowpass", fs, 320, 1.3066);
    this.sub1Lp = new Biquad();
    this.sub2Lp = new Biquad();
    this.toneState = NaN;
    this.env = 0;
    this.envAtk = 1 - Math.exp(-1 / (0.002 * fs));
    this.envRel = 1 - Math.exp(-1 / (0.05 * fs));
    this.high = false;
    this.ff1 = 1;
    this.ff2 = 1;
    this.gMute = new Smooth(fs, 10, 0);
    this.gDry = new Smooth(fs, 20, 1);
    this.gO1 = new Smooth(fs, 20, 0.8);
    this.gO2 = new Smooth(fs, 20, 0);
  }

  process(inputs, outputs, p) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];
    if (!input) { out.fill(0); return true; }

    const tone = clamp(p.tone[0], 150, 2000);
    if (tone !== this.toneState) {
      this.sub1Lp.set("lowpass", this.fs, tone, Math.SQRT1_2);
      this.sub2Lp.set("lowpass", this.fs, tone * 0.6, Math.SQRT1_2);
      this.toneState = tone;
    }
    const dryT = p.dry[0], o1T = p.oct1[0], o2T = p.oct2[0];
    const floor = 2e-4; // ~ -74 dBFS: below this, mute the sub to stop chatter

    for (let i = 0; i < out.length; i++) {
      const dry = input[i];
      const xf = this.track.tick(this.hp.tick(dry));
      const ax = Math.abs(xf);
      this.env += (ax > this.env ? this.envAtk : this.envRel) * (ax - this.env);

      // Schmitt trigger relative to the envelope rejects harmonics/noise
      const h = 0.25 * this.env + 1e-5;
      if (!this.high && xf > h) {
        this.high = true;
        this.ff1 = -this.ff1;
        if (this.ff1 > 0) this.ff2 = -this.ff2;
      } else if (this.high && xf < -h) {
        this.high = false;
      }

      const m = this.gMute.tick(this.env > floor ? 1 : 0);
      const s1 = this.sub1Lp.tick(xf * this.ff1) * m;
      const s2 = this.sub2Lp.tick(xf * this.ff1 * this.ff2) * m;
      out[i] =
        dry * this.gDry.tick(dryT) +
        1.6 * s1 * this.gO1.tick(o1T) +
        1.8 * s2 * this.gO2.tick(o2T);
    }
    for (let c = 1; c < output.length; c++) output[c].set(out);
    return true;
  }
}

// ---------------------------------------------------------------------------
// "Bloom" pad reverb
// ---------------------------------------------------------------------------
// A huge, slow, synth-pad style reverb for ambient guitar:
//   input -> swell (ducks pick attacks so notes fade in) -> 4 allpass diffusers
//   -> 8-line feedback delay network with modulated reads and damping.
// Pitch shifters sit *inside* three of the eight feedback paths, so every trip
// round the tank climbs an octave (shimmer) or drops one (sub): the tail blooms
// into octaves instead of just echoing back. The pitch shifters are unity gain
// and every line loses energy each pass, so the tank always decays.
// The wet signal then goes through an optional lo-fi crush and a tone filter.

// Schroeder allpass used for input diffusion.
class Allpass {
  constructor(n, g) { this.buf = new Float32Array(n); this.n = n; this.i = 0; this.g = g; }
  tick(x) {
    const z = this.buf[this.i];
    const v = x + this.g * z;
    this.buf[this.i] = v;
    this.i = this.i + 1 === this.n ? 0 : this.i + 1;
    return z - this.g * v;
  }
}

function pow2AtLeast(n) { let p = 1; while (p < n) p <<= 1; return p; }

// Delay-line pitch shifter: two read taps sweep through a short window, each
// Hann-faded, half a window apart (the fades sum to exactly 1).
class PitchShifter {
  constructor(fs, ratio, windowMs) {
    this.W = Math.round((fs * windowMs) / 1000);
    this.buf = new Float32Array(pow2AtLeast(this.W + 8));
    this.mask = this.buf.length - 1;
    this.w = 0;
    this.phase = 0;
    this.step = (1 - ratio) / this.W;
  }
  read(d) {
    const pos = this.w - d;
    const i0 = Math.floor(pos);
    const f = pos - i0;
    const a = this.buf[i0 & this.mask], b = this.buf[(i0 + 1) & this.mask];
    return a + (b - a) * f;
  }
  tick(x) {
    this.buf[this.w & this.mask] = x;
    let p = this.phase + this.step;
    p -= Math.floor(p);
    this.phase = p;
    let q = p + 0.5; if (q >= 1) q -= 1;
    const sp = Math.sin(Math.PI * p), sq = Math.sin(Math.PI * q);
    const y = this.read(p * this.W + 1) * sp * sp + this.read(q * this.W + 1) * sq * sq;
    this.w++;
    return y;
  }
}

// In-place 8-point fast Walsh-Hadamard transform, scaled to stay lossless.
function hadamard8(v) {
  for (let h = 1; h < 8; h <<= 1) {
    for (let i = 0; i < 8; i += h << 1) {
      for (let j = i; j < i + h; j++) {
        const a = v[j], b = v[j + h];
        v[j] = a + b; v[j + h] = a - b;
      }
    }
  }
  const s = 1 / Math.sqrt(8);
  for (let i = 0; i < 8; i++) v[i] *= s;
}

const PAD_LINE_MS = [37.3, 43.1, 51.7, 59.9, 67.3, 79.1, 89.9, 101.3];
const PAD_DIFFUSER_MS = [4.7, 6.3, 9.1, 13.7];
const PAD_SHIMMER_LINES = [0]; // octave up in this feedback path (one line keeps the climb slow)
const PAD_SUB_LINE = 5; // octave down in this one
// The two Hann-faded taps average 3/4 power on uncorrelated material.
const PS_COMP = Math.sqrt(4 / 3);

class PadReverbProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    const k = { automationRate: "k-rate" };
    return [
      { name: "decay", defaultValue: 8, minValue: 1, maxValue: 30, ...k },
      { name: "shimmer", defaultValue: 0.4, minValue: 0, maxValue: 1, ...k },
      { name: "sub", defaultValue: 0, minValue: 0, maxValue: 1, ...k },
      { name: "swell", defaultValue: 0.5, minValue: 0, maxValue: 1, ...k },
      { name: "tone", defaultValue: 4000, minValue: 300, maxValue: 12000, ...k },
      { name: "crush", defaultValue: 0, minValue: 0, maxValue: 1, ...k },
      { name: "mix", defaultValue: 0.5, minValue: 0, maxValue: 1, ...k },
    ];
  }

  constructor() {
    super();
    const fs = sampleRate;
    this.fs = fs;
    this.inHp = new Biquad().set("highpass", fs, 80);
    this.diffusers = PAD_DIFFUSER_MS.map((ms) => new Allpass(Math.round((fs * ms) / 1000), 0.7));

    this.len = PAD_LINE_MS.map((ms) => (fs * ms) / 1000);
    this.modDepth = (fs * 0.6) / 1000; // +/- 0.6 ms of read wobble = gentle chorus in the tail
    this.lines = this.len.map((L) => new Float32Array(pow2AtLeast(Math.ceil(L + this.modDepth) + 4)));
    this.masks = this.lines.map((b) => b.length - 1);
    this.w = 0;
    this.lfoPhase = PAD_LINE_MS.map((_, i) => i / 8);
    this.lfoInc = PAD_LINE_MS.map((_, i) => (0.07 + 0.031 * i) / fs);
    this.damp = PAD_LINE_MS.map(() => new OnePole(fs, 4000));
    // DC blocker in every line; a real low cut only on the sub-octave line,
    // where it stops the -1 octave piling up into mud.
    this.loopHp = PAD_LINE_MS.map((_, j) => new OnePole(fs, j === PAD_SUB_LINE ? 60 : 3));
    this.gains = new Float32Array(8);
    this.v = new Float32Array(8);
    this.decayState = NaN;
    this.toneState = NaN;

    this.up = PAD_SHIMMER_LINES.map(() => new PitchShifter(fs, 2, 60));
    this.down = new PitchShifter(fs, 0.5, 80);

    this.fastEnv = 0; this.slowEnv = 0;
    this.fastA = 1 - Math.exp(-1 / (0.005 * fs));
    this.slowA = 1 - Math.exp(-1 / (0.6 * fs));

    this.crushHold = 0; this.crushCount = 0;
    this.toneLp = new Biquad().set("lowpass", fs, 4000, 0.7);

    this.sShimmer = new Smooth(fs, 50, 0.4);
    this.sSub = new Smooth(fs, 50, 0);
    this.sSwell = new Smooth(fs, 50, 0.5);
    this.sMix = new Smooth(fs, 30, 0.5);
  }

  update(decay, tone) {
    if (decay !== this.decayState) {
      // per-line gain for a -60 dB tail after `decay` seconds
      for (let j = 0; j < 8; j++) this.gains[j] = Math.pow(10, (-3 * this.len[j]) / (decay * this.fs));
      this.decayState = decay;
    }
    if (tone !== this.toneState) {
      // In-loop damping sits well above the tone knob: it darkens the tail over
      // time without cutting the decay short.
      const damp = clamp(tone * 2.5, 2000, this.fs * 0.45);
      for (let j = 0; j < 8; j++) this.damp[j].setFreq(this.fs, damp);
      this.toneLp.set("lowpass", this.fs, tone, 0.7);
      this.toneState = tone;
    }
  }

  process(inputs, outputs, p) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const out = output[0];

    this.update(clamp(p.decay[0], 1, 30), clamp(p.tone[0], 300, 12000));
    const shimmerT = clamp(p.shimmer[0], 0, 1);
    const subT = clamp(p.sub[0], 0, 1);
    const swellT = clamp(p.swell[0], 0, 1);
    const mixT = clamp(p.mix[0], 0, 1);
    const crush = clamp(p.crush[0], 0, 1);
    const holdN = 1 + Math.floor(crush * crush * 15);
    const q = Math.pow(2, 15 - crush * 11);

    const v = this.v, lines = this.lines, masks = this.masks;
    for (let i = 0; i < out.length; i++) {
      const dry = input ? input[i] : 0;

      // Swell: the fast envelope jumps on a pick attack, the slow one lags, so
      // their ratio ducks the attack and lets the sustain through.
      const a = Math.abs(dry);
      this.fastEnv += this.fastA * (a - this.fastEnv);
      this.slowEnv += this.slowA * (a - this.slowEnv);
      const duck = Math.min(1, this.slowEnv / (this.fastEnv + 1e-9));
      const sw = this.sSwell.tick(swellT);
      let x = this.inHp.tick(dry) * (1 - sw + sw * duck * duck);
      for (let d = 0; d < 4; d++) x = this.diffusers[d].tick(x);

      // Read the eight lines (each with its own slow LFO on the read point).
      let wet = 0;
      for (let j = 0; j < 8; j++) {
        let ph = this.lfoPhase[j] + this.lfoInc[j];
        if (ph >= 1) ph -= 1;
        this.lfoPhase[j] = ph;
        const pos = this.w - this.len[j] - this.modDepth * (1 + Math.sin(2 * Math.PI * ph));
        const i0 = Math.floor(pos);
        const f = pos - i0;
        const buf = lines[j], m = masks[j];
        const s0 = buf[i0 & m], s1 = buf[(i0 + 1) & m];
        v[j] = s0 + (s1 - s0) * f;
        wet += j & 1 ? -v[j] : v[j];
      }
      wet *= 0.4;

      hadamard8(v);

      const sh = this.sShimmer.tick(shimmerT);
      const sb = this.sSub.tick(subT);
      // Equal-power blend: the shifted signal is uncorrelated with the original,
      // so a plain linear crossfade would drain the tank at mid settings.
      const shA = Math.cos(sh * Math.PI * 0.5), shB = Math.sin(sh * Math.PI * 0.5) * PS_COMP;
      for (let k = 0; k < PAD_SHIMMER_LINES.length; k++) {
        const j = PAD_SHIMMER_LINES[k];
        v[j] = shA * v[j] + shB * this.up[k].tick(v[j]);
      }
      const sbA = Math.cos(sb * Math.PI * 0.5), sbB = Math.sin(sb * Math.PI * 0.5) * PS_COMP;
      v[PAD_SUB_LINE] = sbA * v[PAD_SUB_LINE] + sbB * this.down.tick(v[PAD_SUB_LINE]);

      const wi = this.w;
      for (let j = 0; j < 8; j++) {
        let y = this.damp[j].tick(v[j] * this.gains[j]);
        y -= this.loopHp[j].tick(y);
        y = Math.tanh(y + (j & 2 ? -x : x) * 0.4); // tanh only bites if the tank runs hot
        lines[j][wi & masks[j]] = y;
      }
      this.w = (wi + 1) & 0x3fffffff;

      // Lo-fi crush: sample-rate hold plus bit reduction, scaled by one knob.
      if (crush > 0) {
        if (this.crushCount <= 0) { this.crushHold = Math.round(wet * q) / q; this.crushCount = holdN; }
        this.crushCount--;
        wet = this.crushHold;
      }
      wet = this.toneLp.tick(wet);

      const mx = this.sMix.tick(mixT);
      out[i] = dry * Math.cos(mx * Math.PI * 0.5) + wet * Math.sin(mx * Math.PI * 0.5);
    }
    for (let c = 1; c < output.length; c++) output[c].set(out);
    return true;
  }
}

registerProcessor("ocd-drive", OcdDriveProcessor);
registerProcessor("bass-fuzz", BassFuzzProcessor);
registerProcessor("octave-down", OctaveDownProcessor);
registerProcessor("pad-reverb", PadReverbProcessor);

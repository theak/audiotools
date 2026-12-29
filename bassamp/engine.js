// Bass amp engine. The whole signal chain runs in this one processor, so the effects add no
// buffering of their own: whatever delay you hear comes from the browser and the audio device.
// Order: trim, gate, compressor, octave, filter, drive, preamp, EQ, cabinet, chorus, master, limiter.
const SRATE = sampleRate, TAU = 2 * Math.PI;
const dB = x => Math.pow(10, x / 20), clamp = (x, a, b) => x < a ? a : x > b ? b : x;
const pole = sec => 1 - Math.exp(-1 / (sec * SRATE));

class Biquad {
  constructor() { this.b0 = 1; this.b1 = this.b2 = this.a1 = this.a2 = this.z1 = this.z2 = 0; }
  set(type, f, q = .707, gain = 0, sr = SRATE) {
    const w = TAU * Math.min(f, sr * .45) / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q), A = Math.pow(10, gain / 40), s = 2 * Math.sqrt(A) * al;
    let b0, b1, b2, a0, a1, a2;
    if (type === 'lp') { b1 = 1 - c; b0 = b2 = b1 / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === 'hp') { b1 = -1 - c; b0 = b2 = -b1 / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
    else if (type === 'pk') { b0 = 1 + al * A; b1 = a1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a2 = 1 - al / A; }
    else {
      const k = type === 'ls' ? 1 : -1; // low shelf, or high shelf
      b0 = A * (A + 1 - k * (A - 1) * c + s); b1 = k * 2 * A * (A - 1 - k * (A + 1) * c); b2 = A * (A + 1 - k * (A - 1) * c - s);
      a0 = A + 1 + k * (A - 1) * c + s; a1 = -k * 2 * (A - 1 + k * (A + 1) * c); a2 = A + 1 + k * (A - 1) * c - s;
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
    return this;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2; this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
  // Values too small to hear become very slow to compute, so drop them.
  flush() { if (Math.abs(this.z1) < 1e-15) this.z1 = 0; if (Math.abs(this.z2) < 1e-15) this.z2 = 0; }
}

// Distortion at four times the sample rate, which keeps harsh digital aliasing out. The filters are
// minimum phase, so this costs a few samples, not a buffer.
const SHAPES = {
  tube: x => Math.tanh(x + .35) - .3364,
  dist: x => { const a = clamp(x, -1, 1); return 1.5 * (a - a * a * a / 3); },
  fuzz: x => clamp(x + .25 * Math.abs(x) - .06, -.8, 1)
};
class Shaper {
  constructor() { this.last = 0; this.f1 = new Biquad().set('lp', SRATE * .36, .541, 0, SRATE * 4); this.f2 = new Biquad().set('lp', SRATE * .36, 1.307, 0, SRATE * 4); }
  run(x, fn) {
    const d = (x - this.last) / 4; let v = this.last, y = 0;
    for (let i = 0; i < 4; i++) { v += d; y = this.f2.run(this.f1.run(fn(v))); }
    this.last = x; return y;
  }
  flush() { this.f1.flush(); this.f2.flush(); }
}

// Cabinet voicings: filters shaped like typical cabinets, not recordings of real ones.
const CABS = {
  di: [],
  '1x15': [['hp', 42, .9], ['pk', 85, 1, 3.5], ['pk', 480, .8, -3], ['pk', 1300, 1, 1.5], ['lp', 2600, .8], ['lp', 3400, .6]],
  '4x10': [['hp', 52, .8], ['pk', 115, 1, 2.5], ['pk', 420, .9, -2.5], ['pk', 2200, 1.1, 3.5], ['lp', 4600, .9], ['lp', 5600, .6]],
  '8x10': [['hp', 56, .7], ['pk', 150, .8, 3.5], ['pk', 380, 1, -3], ['pk', 1500, 1, 3.5], ['lp', 3900, .9], ['lp', 4800, .6]]
};

class Amp extends AudioWorkletProcessor {
  constructor() {
    super();
    // Knobs run 0 to 10, tone controls in dB, switches 0 or 1. c holds the smoothed values in use.
    this.p = { trim: 0, gate: 0, comp: 0, squeeze: 4, attack: 4, compLevel: 5, oct: 0, sub: 6, octDry: 8, filt: 0, sens: 5, peak: 5, decay: 4,
      drv: 0, drive: 5, tone: 5, blend: 6, drvLevel: 5, gain: 3, bass: 0, mid: 0, midF: 5, treble: 0, deep: 0, bright: 0,
      cho: 0, rate: 3, depth: 5, choMix: 5, master: 5, mute: 0 };
    this.c = { ...this.p }; this.c.mute = 1; this.c.master = 0;
    this.voice = 'tube'; this.cab = '4x10'; this.chan = 0; this.riff = null; this.rp = 0; this.dirty = true;
    const B = () => new Biquad();
    Object.assign(this, { hp: B(), octLp: B(), octLp2: B(), octOut: B(), octOut2: B(), drvHp: B(), drvDc: B(), drvTone: B(), preDc: B().set('hp', 18),
      eq: [B(), B(), B(), B(), B()], cabF: CABS['4x10'].map(a => B().set(...a)), choHp: B().set('hp', 160), drvS: new Shaper(), preS: new Shaper() });
    this.hp.set('hp', 28); this.octLp.set('lp', 130, .7); this.octLp2.set('lp', 300, .7); this.octOut.set('lp', 170, .7); this.octOut2.set('lp', 260, .7); this.drvDc.set('hp', 25);
    Object.assign(this, { gEnv: 0, gGain: 0, gOpen: false, cEnv: 0, oEnv: 0, flip: 1, armed: false, fEnv: 0, s1: 0, s2: 0, lim: 0, dl: new Float32Array(8192), dn: 0, ph: 0, m0: 0,
      pkIn: 0, pkOut: 0, gr: 1, limited: false, k: 0, calib: null, dip: 1 });
    this.port.onmessage = e => this[e.data.t](e.data);
  }
  set(d) {
    Object.assign(this.p, d.p);
    if (d.voice) this.voice = d.voice;
    if (d.chan != null) this.chan = d.chan;
    if (d.cab && d.cab !== this.cab) { this.cab = d.cab; this.dip = 0; }
    this.dirty = true;
  }
  source(d) { this.riff = d.buf; this.rp = 0; }
  measure() {
    const N = Math.round(.006 * SRATE), tpl = new Float32Array(N), gap = Math.round(.45 * SRATE);
    for (let i = 0; i < N; i++) { const s = i / SRATE; tpl[i] = .6 * Math.sin(TAU * (1500 * s + 4000 / .012 * s * s)) * Math.sin(Math.PI * i / N) ** 2; }
    this.calib = { n: 0, tpl, gap, first: Math.round(.2 * SRATE), buf: new Float32Array(gap * 6) };
  }

  tune() { // once per block, ease every control toward its knob and rebuild the filters that depend on it
    const c = this.c, p = this.p; let moving = this.dirty;
    for (const k in p) { const d = p[k] - c[k]; if (Math.abs(d) > .0005) { c[k] += d * .15; moving = true; } else c[k] = p[k]; }
    if (!moving) return;
    this.dirty = false;
    const e = this.eq;
    e[0].set('ls', 90, .7, c.bass); e[1].set('pk', 200 * Math.pow(15, c.midF / 10), .8, c.mid); e[2].set('hs', 3200, .7, c.treble);
    e[3].set('pk', 55, .8, 6 * c.deep); e[4].set('hs', 5000, .7, 7 * c.bright);
    this.drvHp.set('hp', this.voice === 'dist' ? 140 : this.voice === 'tube' ? 70 : 45);
    this.drvTone.set('lp', 450 * Math.pow(18, c.tone / 10), .7);
  }

  process(inputs, outputs) {
    const inp = inputs[0], [L, R] = outputs[0], dry = outputs[1][0], B = L.length, c = this.c;
    if (this.calib) return this.runCalib(inp, L, R);
    this.tune();
    if (this.dip === 0) { this.cabF = CABS[this.cab].map(a => new Biquad().set(...a)); }
    const i0 = inp[0], i1 = inp[1] || i0, both = this.chan === 2, src = this.chan === 1 ? i1 : i0;
    const trim = dB(c.trim), gateOn = c.gate > .05, gThr = dB(-82 + c.gate * 5), gUp = pole(.002), gDn = pole(.06), gRel = pole(.04);
    const cAtk = pole(.0005 * Math.pow(100, c.attack / 10)), cRel = pole(.14), cThr = -10 - c.squeeze * 3, cSl = 1 - 1 / (2 + c.squeeze * .8), cMake = dB(-cThr * cSl * .45 + (c.compLevel - 5) * 2.4);
    const oRel = pole(.05), sub = c.sub * .22, octDry = c.octDry / 10;
    const fAtk = pole(.004), fRel = pole(.03 * Math.pow(12, c.decay / 10)), sens = Math.pow(1.45, c.sens - 5) * 3.2, damp = 1.5 - c.peak * .132;
    const voice = this.voice, fn = SHAPES[voice], dg = dB(voice === 'tube' ? 10 + c.drive * 3 : voice === 'dist' ? 20 + c.drive * 3.4 : 24 + c.drive * 4), wet = c.blend / 10, dl = dB((c.drvLevel - 5) * 2.4) * (voice === 'tube' ? .3 : voice === 'dist' ? .4 : .26);
    const pg = dB(-8 + c.gain * 3.8), pMake = 1 / Math.pow(pg, .5) * .8;
    const rate = .1 * Math.pow(40, c.rate / 10) / SRATE, dep = c.depth * .00035 * SRATE, cBase = .010 * SRATE, cm = c.cho * c.choMix * .1;
    const m1 = (c.master / 10) ** 2 * 3.6 * (1 - c.mute), dm = (m1 - this.m0) / B, lRel = Math.exp(-1 / (.08 * SRATE));
    const dipTo = this.dip === 0 ? 1 : this.dip, dip0 = this.dip === 0 ? 0 : this.dip; this.dip = dipTo;
    const eq = this.eq, cab = this.cabF, D = this.dl; let g = 0, k = 0, pin = this.pkIn, pout = this.pkOut;

    for (let i = 0; i < B; i++) {
      let x;
      if (this.riff) { x = this.riff[this.rp]; if (++this.rp >= this.riff.length) this.rp = 0; }
      else x = i0 ? (both ? (i0[i] + i1[i]) * .5 : src[i]) : 0;
      if (!(x > -8 && x < 8)) x = 0; // a broken sample must never get stuck in a filter
      x *= trim; dry[i] = x;
      let a = Math.abs(x); if (a > pin) pin = a;
      x = this.hp.run(x);

      a = Math.abs(x); this.gEnv = a > this.gEnv ? a : this.gEnv + (a - this.gEnv) * gRel;
      this.gOpen = !gateOn || this.gEnv > (this.gOpen ? gThr * .5 : gThr);
      this.gGain += ((this.gOpen ? 1 : 0) - this.gGain) * (this.gOpen ? gUp : gDn); x *= this.gGain;

      if (c.comp > .001) {
        a = Math.abs(x); this.cEnv += (a - this.cEnv) * (a > this.cEnv ? cAtk : cRel);
        const over = 20 * Math.log10(this.cEnv + 1e-6) - cThr, gr = over > 0 ? dB(-over * cSl) : 1;
        if (gr < this.gr) this.gr = gr;
        x += (x * gr * cMake - x) * c.comp;
      }
      if (c.oct > .001) {
        const lp = this.octLp.run(this.octLp2.run(x)); a = Math.abs(lp); this.oEnv = a > this.oEnv ? a : this.oEnv + (a - this.oEnv) * oRel;
        if (lp < -.25 * this.oEnv && this.oEnv > 1e-4) this.armed = true;
        else if (lp >= 0 && this.armed) { this.armed = false; this.flip = -this.flip; }
        x += (x * octDry + this.octOut2.run(this.octOut.run(lp * this.flip)) * 2.4 * sub - x) * c.oct;
      }
      if (c.filt > .001) {
        a = Math.abs(x); this.fEnv += (a - this.fEnv) * (a > this.fEnv ? fAtk : fRel);
        if ((i & 7) === 0) { g = Math.tan(Math.PI * Math.min(110 * Math.pow(2, Math.min(5, this.fEnv * sens * 2.6)), 6000) / SRATE); k = 1 / (1 + damp * g + g * g); }
        const hp = (x - (damp + g) * this.s1 - this.s2) * k, bp = g * hp + this.s1, lp = g * bp + this.s2;
        this.s1 = g * hp + bp; this.s2 = g * bp + lp;
        x += ((lp + bp * .3) * 1.7 - x) * c.filt;
      }
      if (c.drv > .001) {
        const y = this.drvTone.run(this.drvDc.run(this.drvS.run(this.drvHp.run(x) * dg, fn))) * dl;
        x += (x * (1 - wet) + y * wet - x) * c.drv;
      }
      x = this.preDc.run(this.preS.run(x * pg, SHAPES.tube)) * pMake;
      x = eq[4].run(eq[3].run(eq[2].run(eq[1].run(eq[0].run(x)))));
      for (let j = 0; j < cab.length; j++) x = cab[j].run(x);

      let l = x, r = x;
      D[this.dn] = c.cho > .001 ? this.choHp.run(x) : 0;
      if (c.cho > .001) {
        this.ph += rate; if (this.ph >= 1) this.ph -= 1;
        for (let s = 0; s < 2; s++) {
          const t = cBase + dep * Math.sin(TAU * (this.ph + s * .25)), n = Math.floor(t), f = t - n, u = D[(this.dn - n) & 8191], w = u + (D[(this.dn - n - 1) & 8191] - u) * f;
          if (s) r += w * cm; else l += w * cm;
        }
      }
      this.dn = (this.dn + 1) & 8191;

      const m = (this.m0 + dm * (i + 1)) * (dip0 + (dipTo - dip0) * i / B); l *= m; r *= m;
      a = Math.max(Math.abs(l), Math.abs(r)); this.lim = a > this.lim ? a : this.lim * lRel;
      if (this.lim > .9) { const q = .9 / this.lim; l *= q; r *= q; a *= q; this.limited = true; }
      if (a > pout) pout = a;
      L[i] = l; R[i] = r;
    }
    this.m0 = m1; this.pkIn = pin; this.pkOut = pout;
    for (const f of [this.hp, this.octLp, this.octLp2, this.octOut, this.octOut2, this.drvHp, this.drvDc, this.drvTone, this.preDc, this.choHp, this.drvS, this.preS, ...eq, ...cab]) f.flush();
    if (Math.abs(this.s1) < 1e-15) this.s1 = 0; if (Math.abs(this.s2) < 1e-15) this.s2 = 0;
    if (++this.k % 12 === 0) {
      this.port.postMessage({ t: 'meter', in: pin, out: pout, gr: this.gr, limited: this.limited, gate: this.gOpen });
      this.pkIn = this.pkOut = 0; this.gr = 1; this.limited = false;
    }
    return true;
  }

  runCalib(inp, L, R) {
    const d = this.calib, a = inp[0], b = inp[1] || a;
    for (let i = 0; i < L.length; i++, d.n++) {
      if (d.n < d.buf.length) d.buf[d.n] = a ? this.chan === 1 ? b[i] : this.chan === 2 ? (a[i] + b[i]) / 2 : a[i] : 0;
      const y = d.n - d.first, k = Math.floor(y / d.gap), p = y - k * d.gap;
      L[i] = R[i] = y >= 0 && k < 5 && p < d.tpl.length ? d.tpl[p] : 0;
    }
    if (d.n >= d.buf.length) { this.port.postMessage({ t: 'measured', ...d }); this.calib = null; this.m0 = 0; }
    return true;
  }
}
registerProcessor('amp', Amp);

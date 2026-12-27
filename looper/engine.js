// Loop engine. Runs on the audio thread so playback, click and recording share one sample clock.
// A sound played along with loop frame x reaches the input `lat` samples after frame x left the
// engine, so every take is read from the input history at (start + lat + x).
const R = 65536, XF = 192, CAP = 180 * sampleRate;

class Looper extends AudioWorkletProcessor {
  constructor() {
    super();
    Object.assign(this, { n: 0, playing: false, stopping: false, t0: 0, len: 0, bars: 4, beats: 4, countLen: 0,
      click: true, clickVol: .5, stack: false, sel: [0], lat: 0, inLat: 0, mon: 0, master: 1,
      tracks: new Map(), takes: [], ids: 0, prefix: 't', peaks: [0, 0], out: 0, k: 0, calib: null });
    this.ring = [new Float32Array(R), new Float32Array(R)];
    this.port.onmessage = e => this[e.data.t](e.data);
  }
  set(d) { Object.assign(this, d.v); }
  loop(d) {
    // A tempo change while playing carries on from the same place in the bar.
    if (d.keep && this.playing && this.len && this.n >= this.t0) this.t0 = this.n - Math.round((this.n - this.t0) % this.len / this.len * d.len);
    this.len = d.len; this.bars = d.bars; this.beats = d.beats;
  }
  add(d) {
    // Swapping a track's audio while it plays: the old copy fades out as the new one fades in.
    const old = this.tracks.get(d.id); if (old && this.playing) { old.g = 0; this.tracks.set(d.id + '~', old); }
    this.tracks.set(d.id, { ch: d.ch, n: d.ch[0].length, g: d.g, cur: 0, nudge: d.nudge || 0 });
  }
  mix(d) { for (const m of d.m) { const t = this.tracks.get(m.id); if (t) { t.g = m.g; t.nudge = m.nudge; } } }
  remove(d) { this.tracks.delete(d.id); }
  clear() { this.tracks.clear(); this.takes = []; this.playing = false; this.len = 0; }

  newTake(start, off, pass) {
    const size = (this.len || CAP) + XF;
    const t = { id: this.prefix + (++this.ids), start, off, pass, w: 0, limit: this.len ? size : Infinity,
      end: this.len, closing: false, live: false, sel: this.sel.slice(), ch: this.sel.map(() => new Float32Array(size)) };
    this.takes.push(t);
    this.port.postMessage({ t: 'take', id: t.id, start, chans: t.ch.length, len: this.len });
  }
  drop(t) {
    this.takes = this.takes.filter(x => x !== t);
    this.tracks.delete(t.id);
    this.port.postMessage({ t: 'cancel', id: t.id });
  }
  startAt(count) {
    const beat = this.len / (this.bars * this.beats);
    this.countLen = count ? Math.round(beat * this.beats) : 0;
    this.t0 = this.n + this.countLen;
    this.playing = true; this.stopping = false;
  }
  play(d) { if (this.len && !this.playing) this.startAt(d.count); }
  rec(d) {
    const n = this.n, open = this.takes.filter(t => !t.closing), cur = open[open.length - 1];
    if (cur) {
      if (n < cur.start) { this.drop(cur); if (n < this.t0) this.playing = false; return; }
      this.finish(cur, this.len ? .35 : .3);
      return;
    }
    if (!this.len) {
      this.t0 = n; this.countLen = 0; this.playing = true; this.stopping = false;
      return this.newTake(n, this.inLat, 0);
    }
    if (!this.playing || this.stopping) { this.startAt(d.count); return this.newTake(this.t0, this.lat, 0); }
    if (n < this.t0) return this.newTake(this.t0, this.lat, 0);
    // A press just after the top still catches that pass: the input history fills in the start.
    const k = Math.floor((n - this.t0) / this.len), into = n - this.t0 - k * this.len;
    this.newTake(this.t0 + (into < .2 * sampleRate ? k : k + 1) * this.len, this.lat, 0);
  }
  finish(t, min) {
    const got = this.n - t.start;
    if (got < min * sampleRate && (!this.len || t.pass > 0)) {
      this.drop(t);
      if (!this.len) this.playing = false;
      return;
    }
    t.closing = true;
    if (!this.len) {
      this.len = got; t.end = got; t.limit = got + XF;
      this.port.postMessage({ t: 'looped', len: got });
    } else if (got < this.len) { t.end = got; t.limit = got; }
  }
  stop() {
    for (const t of this.takes.filter(t => !t.closing)) this.n < t.start ? this.drop(t) : this.finish(t, .3);
    if (this.playing) this.stopping = true;
  }
  discard() {
    for (const t of this.takes.filter(t => !t.closing)) this.drop(t);
    if (!this.len || this.n < this.t0) this.playing = false;
  }
  calibrate() {
    if (this.playing) return;
    const N = Math.round(.006 * sampleRate), tpl = new Float32Array(N);
    for (let i = 0; i < N; i++) { const s = i / sampleRate; tpl[i] = .6 * Math.sin(2 * Math.PI * (1500 * s + 4000 / .012 * s * s)) * Math.sin(Math.PI * i / N) ** 2; }
    const gap = Math.round(.45 * sampleRate);
    this.calib = { n0: this.n, tpl, gap, ch: this.sel[0], buf: new Float32Array(gap * 6), first: Math.round(.2 * sampleRate) };
  }

  advanceTakes(B) {
    const n = this.n;
    for (const t of this.takes.slice()) {
      if (!this.len && !t.closing && n - t.start >= CAP) this.finish(t, 0);
      const to = Math.min(n + B - t.start - t.off, t.limit), from = t.w;
      if (to > from) {
        t.ch.forEach((c, j) => { const r = this.ring[t.sel[j]]; for (let x = from; x < to; x++) c[x] = r[(t.start + t.off + x) & (R - 1)]; });
        t.w = to;
        this.port.postMessage({ t: 'chunk', id: t.id, at: from, ch: t.ch.map(c => c.slice(from, to)) });
      }
      const wrapped = this.len && n + B > t.start + this.len;
      if (!t.live && wrapped) {
        const auto = !t.closing;
        t.live = true; t.closing = true;
        this.tracks.set(t.id, { ch: t.ch, n: this.len, g: 1, cur: 0, nudge: 0 });
        if (auto && this.stack && this.playing && !this.stopping) this.newTake(t.start + this.len, this.lat, t.pass + 1);
      }
      if (t.w >= t.limit) {
        for (const c of t.ch) bake(c, this.len, t.end);
        if (!t.live) this.tracks.set(t.id, { ch: t.ch, n: this.len, g: 1, cur: 0, nudge: 0 });
        this.takes = this.takes.filter(x => x !== t);
        this.port.postMessage({ t: 'done', id: t.id, end: t.end, len: this.len });
      }
    }
  }
  tick(p, first) {
    const s = p / sampleRate;
    return s > .06 ? 0 : Math.sin(2 * Math.PI * (first ? 1760 : 1175) * s) * Math.exp(-s / .009) * this.clickVol;
  }

  process(inputs, outputs) {
    const inp = inputs[0], [L, Rt] = outputs[0], B = L.length, n = this.n, len = this.len;
    for (let c = 0; c < 2; c++) {
      const src = inp[c], r = this.ring[c]; let pk = this.peaks[c];
      for (let i = 0; i < B; i++) { const v = src ? src[i] : 0; r[(n + i) & (R - 1)] = v; const a = v < 0 ? -v : v; if (a > pk) pk = a; }
      this.peaks[c] = pk;
    }
    this.advanceTakes(B);

    if (this.calib) {
      const c = this.calib;
      for (let i = 0; i < B; i++) {
        const x = n + i - c.n0;
        if (x < c.buf.length) c.buf[x] = this.ring[c.ch][(n + i) & (R - 1)];
        const y = x - c.first, k = Math.floor(y / c.gap), p = y - k * c.gap;
        if (y >= 0 && k < 5 && p < c.tpl.length) L[i] = Rt[i] = c.tpl[p];
      }
      if (n + B - c.n0 >= c.buf.length) { this.port.postMessage({ t: 'calib', ...c }); this.calib = null; }
    } else {
      if (this.playing && len) {
        for (const [id, t] of this.tracks) {
          const a = t.ch[0], b = t.ch[1] || a, d = (t.g - t.cur) / B; let g = t.cur;
          let p = (((n - this.t0 - t.nudge) % len) + len) % len;
          for (let i = 0; i < B; i++) {
            g += d;
            if (n + i >= this.t0) { const x = p % t.n; L[i] += a[x] * g; Rt[i] += b[x] * g; }
            if (++p >= len) p = 0;
          }
          t.cur = t.g; if (!t.g && id.endsWith('~')) this.tracks.delete(id);
        }
        const beat = len / (this.bars * this.beats);
        for (let i = 0; i < B; i++) {
          let x = n + i - this.t0; const counting = x < 0;
          if (counting) x += this.countLen; else x %= len;
          if (x >= 0 && (counting || this.click)) {
            const b = Math.floor(x / beat), v = this.tick(x - b * beat, b % this.beats === 0);
            L[i] += v; Rt[i] += v;
          }
        }
      }
      if (this.stopping) {
        for (let i = 0; i < B; i++) { const f = 1 - (i + 1) / B; L[i] *= f; Rt[i] *= f; }
        this.playing = this.stopping = false;
      }
      if (this.mon) {
        const a = this.ring[this.sel[0]], b = this.ring[this.sel[this.sel.length - 1]];
        for (let i = 0; i < B; i++) { const x = (n + i) & (R - 1); L[i] += a[x] * this.mon; Rt[i] += b[x] * this.mon; }
      }
      for (let i = 0; i < B; i++) {
        const l = L[i] * this.master, r = Rt[i] * this.master, m = Math.max(Math.abs(l), Math.abs(r));
        if (m > this.out) this.out = m;
        L[i] = l > 1 ? 1 : l < -1 ? -1 : l; Rt[i] = r > 1 ? 1 : r < -1 ? -1 : r;
      }
    }
    this.n += B;
    if (++this.k % 8 === 0) {
      const t = this.takes.filter(t => !t.closing).pop();
      this.port.postMessage({ t: 'st', n: this.n, playing: this.playing, t0: this.t0, len: this.len, peaks: this.peaks, out: this.out,
        take: t ? { id: t.id, start: t.start, w: t.w } : null, busy: this.takes.length > 0 });
      this.peaks = [0, 0]; this.out = 0;
    }
    return true;
  }
}
// Full passes: blend what was played just past the end into the start, so held notes wrap without a click.
// Short passes: fade both edges.
function bake(c, len, end) {
  const full = end >= len;
  for (let i = 0; i < XF && i < len; i++) {
    const f = i / XF;
    c[i] = c[i] * f + (full ? c[len + i] * (1 - f) : 0);
    if (!full && end - 1 - i >= 0) c[end - 1 - i] *= f;
  }
}
registerProcessor('looper', Looper);

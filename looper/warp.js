// Snap notes to the beat. Finds note starts in a loop, moves those near a grid line onto it, and
// time-stretches between them at the original pitch. Each attack is copied untouched. All positions wrap.
const Warp = (() => {
  const H = 128, mod = (x, n) => ((x % n) + n) % n;

  function onsets(ch, len, sr) {
    const N = Math.floor(len / H), full = new Float64Array(N), high = new Float64Array(N);
    for (const c of ch) for (let i = 0; i < N * H; i++) { const v = c[i], d = v - c[i ? i - 1 : len - 1], k = i / H | 0; full[k] += v * v; high[k] += d * d; }
    const str = new Float64Array(N), top = e => e.reduce((a, b) => Math.max(a, b), 0), W = 6, tops = [full, high].map(top);
    if (tops[0] < 1e-6) return [];
    [full, high].forEach((e, q) => {
      const floor = tops[q] * 1e-4;
      for (let i = 0; i < N; i++) {
        let now = 0, was = 0; for (let j = 0; j < W; j++) { now += e[(i + j) % N]; was += e[mod(i - 1 - j, N)]; }
        if (now / W > tops[q] * 2e-3) str[i] = Math.max(str[i], 10 * Math.log10((now / W + floor) / (was / W + floor)));
      }
    });
    const gap = Math.round(.08 * sr / H), cand = [...str.keys()].filter(i => str[i] > 5).sort((a, b) => str[b] - str[a]), keep = [];
    for (const i of cand) if (keep.every(k => { const d = Math.abs(k - i); return Math.min(d, N - d) >= gap; })) keep.push(i);
    return keep.map(i => {
      // Walk to the first moment the level clears a quarter of the new note's early peak.
      let pre = 0, pk = 0; const at = x => { let m = 0; for (const c of ch) m = Math.max(m, Math.abs(c[mod(x, len)])); return m; };
      const from = (i - 3) * H; for (let x = from - 512; x < from; x++) pre = Math.max(pre, at(x)); for (let x = from; x < from + 10 * H; x++) pk = Math.max(pk, at(x));
      const th = pre + (pk - pre) * .25; let x = from; while (x < from + 10 * H && at(x) < th) x++;
      return { at: mod(pk > pre * 1.05 ? x - 48 : i * H, len), s: str[i] };
    }).sort((a, b) => a.at - b.at);
  }

  function plan(ons, len, steps) {
    const g = len / steps, best = new Map();
    ons.forEach((o, i) => { const k = Math.round(o.at / g), d = o.at - k * g, score = o.s * (1 - Math.abs(d) / (g * .32)); if (score > 0 && score > (best.get(k % steps)?.score || 0)) best.set(k % steps, { i, score, move: -d }); });
    const move = new Map([...best.values()].map(b => [b.i, b.move])); if (!move.size) return null;
    const n = ons.length, marks = ons.map((o, i) => {
      if (move.has(i)) return { src: o.at, dst: o.at + move.get(i), hit: true };
      // Notes between grid lines keep their place relative to the snapped notes either side.
      let a = i, b = i; do a = mod(a - 1, n); while (!move.has(a)); do b = (b + 1) % n; while (!move.has(b));
      const da = mod(o.at - ons[a].at, len) || len, db = mod(ons[b].at - o.at, len) || len;
      return { src: o.at, dst: o.at + (move.get(a) * db + move.get(b) * da) / (da + db) };
    });
    for (const m of marks) { m.src = Math.round(m.src); m.dst = Math.round(m.dst); }
    return marks;
  }

  function render(ch, len, marks, outLen = len) {
    const N = 2048, S = N / 2, SEEK = 640, X = 144, out = ch.map(() => new Float32Array(outLen)), n = marks.length;
    const mono = new Float32Array(len); for (const c of ch) for (let i = 0; i < len; i++) mono[i] += c[i];
    marks.forEach((m, q) => {
      const nx = marks[(q + 1) % n], sl = mod(nx.src - m.src, len) || len, dl = n === 1 ? outLen : mod(nx.dst - m.dst, outLen) || outLen;
      const pos = [0]; // source start of each overlapping frame, relative to this note
      if (sl !== dl) for (let k = 1; k * S < dl; k++) {
        const o = k * S, nat = pos[k - 1] + S, want = o * sl / dl, last = Math.max(0, sl - X - Math.min(N, dl - o));
        if (Math.abs(nat - want) < SEEK / 2 && nat <= last) { pos.push(nat); continue; }
        const lo = Math.max(0, Math.round(Math.min(want, last)) - SEEK), hi = Math.min(last, Math.round(want) + SEEK); let bp = Math.max(0, Math.min(Math.round(want), last)), bs = -Infinity;
        const score = p => { let xy = 0, yy = 1e-9; for (let i = 0; i < S; i += 4) { const a = mono[mod(m.src + nat + i, len)], b = mono[mod(m.src + p + i, len)]; xy += a * b; yy += b * b; } return xy / Math.sqrt(yy); };
        for (let p = lo; p <= hi; p += 4) { const s = score(p); if (s > bs) { bs = s; bp = p; } }
        for (let p = Math.max(lo, bp - 3), e = Math.min(hi, bp + 3); p <= e; p++) { const s = score(p); if (s > bs) { bs = s; bp = p; } }
        pos.push(bp);
      }
      for (let o = -X; o < dl; o++) {
        // Neighbouring notes cross-fade over the 3 ms before each attack.
        const edge = o < 0 ? (o + X) / X : o >= dl - X ? (dl - o) / X : 1, y = mod(m.dst + o, outLen);
        const k = o < 0 || sl === dl ? 0 : Math.min(pos.length - 1, o / S | 0), i = o - k * S, f = k && i < S ? .5 - .5 * Math.cos(Math.PI * i / S) : 1;
        ch.forEach((c, j) => { let v = c[mod(m.src + pos[k] + i, len)]; if (f < 1) v = v * f + c[mod(m.src + pos[k - 1] + S + i, len)] * (1 - f); out[j][y] += v * edge; });
      }
    });
    return out;
  }

  function snap(ch, len, sr, steps) {
    const marks = plan(onsets(ch, len, sr), len, steps); if (!marks) return null;
    const hits = marks.filter(m => m.hit), moves = hits.map(m => Math.abs(m.dst - m.src));
    return { marks, ch: render(ch, len, marks), count: hits.length, most: Math.max(...moves) / sr * 1000 };
  }
  // Fits a whole loop to a new length. Every attack is copied untouched to its new place; only what rings between them is stretched.
  function stretch(ch, len, outLen, sr) {
    const r = outLen / len, marks = onsets(ch, len, sr).map(o => ({ src: Math.round(o.at), dst: Math.round((o.at + 48) * r) - 48 }));
    return render(ch, len, marks.length ? marks : [{ src: 0, dst: 0 }], outLen);
  }
  // Where a moment in the recording lands after snapping, or with back set, where a snapped moment came from.
  function map(x, len, marks, back) {
    const [f, t] = back ? ['dst', 'src'] : ['src', 'dst'], n = marks.length; let q = 0;
    for (let i = 1; i < n; i++) if (mod(x - marks[i][f], len) < mod(x - marks[q][f], len)) q = i;
    const m = marks[q], nx = marks[(q + 1) % n], span = k => mod(nx[k] - m[k], len) || len;
    return mod(Math.round(m[t] + mod(x - m[f], len) * span(t) / span(f)), len);
  }
  return { onsets, plan, render, snap, stretch, map };
})();
if (typeof module !== 'undefined') module.exports = Warp;

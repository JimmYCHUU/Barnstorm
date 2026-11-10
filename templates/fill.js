// Content-aware fill for the space around a photo, the way Photoshop's Content-Aware Fill works (PatchMatch: Barnes et al. 2009,
// image completion after Wexler et al. 2007). The gap is filled with 7x7 patches of the photo itself that fit what is already
// there, from coarse to fine, so the auction hall's wall carries on above the car and its floor below (Jim, 2 Nov 2026: "expand
// the background with the pixels around it. intelligent fill"). No AI, and nothing is invented: every pixel is copied from the
// photo. The plates are blurred first, so a plate can never be copied out of its blur box.
(function () {
  const R = 3;                                 // patch radius: 7x7 patches
  const ITERS = [8, 5, 3, 2, 2];               // rounds of match-and-vote per level, coarsest first
  // Where each band copies from: the band above from the top 45% of the photo (wall), the band below only from the bottom 20%,
  // which is floor; any higher and it picks up flat panels of the car's body and lays them on the floor as grey blocks.
  const ABOVE = 0.45, BELOW = 0.2;

  // A seeded random generator, so the same photo always gets the same fill.
  function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

  // Halve an image, keeping a pixel only if all four pixels under it are known.
  function down(L) {
    const w = L.w >> 1, h = L.h >> 1, img = new Float32Array(w * h * 3), known = new Uint8Array(w * h), keep = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const o = y * w + x, a = (2 * y) * L.w + 2 * x, idx = [a, a + 1, a + L.w, a + L.w + 1];
      known[o] = idx.every((i) => L.known[i]) ? 1 : 0;
      keep[o] = idx.every((i) => L.keep[i]) ? 1 : 0;
      for (let c = 0; c < 3; c++) img[o * 3 + c] = idx.reduce((s, i) => s + L.img[i * 3 + c], 0) / 4;
    }
    return { w, h, img, known, keep, rect: { x0: L.rect.x0 / 2, y0: L.rect.y0 / 2, x1: L.rect.x1 / 2, y1: L.rect.y1 / 2 } };
  }

  // Shrink a mask by r: a pixel stays only if the whole (2r+1) square around it was set.
  function erode(m, w, h, r) {
    const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) { let run = 0; for (let x = 0; x < w; x++) { run = m[y * w + x] ? run + 1 : 0; t[y * w + x] = run; } }
    for (let y = 0; y < h; y++) for (let x = r; x < w - r; x++) {
      let ok = t[y * w + x + r] >= 2 * r + 1;
      if (ok) for (let dy = -r; dy <= r && ok; dy++) { const yy = y + dy; ok = yy >= 0 && yy < h && t[yy * w + x + r] >= 2 * r + 1; }
      o[y * w + x] = ok ? 1 : 0;
    }
    return o;
  }

  function complete(L, prev, iters, rand) {
    const { w, h, img, known } = L;
    // Which part of the photo each gap may copy from: above the photo from its top, below from its bottom, beside it from all of it.
    const ph = L.rect.y1 - L.rect.y0, topLimit = L.rect.y0 + ph * ABOVE, botLimit = L.rect.y1 - ph * BELOW;
    const okSrc = erode(L.keep, w, h, R);
    // A photo as wide as the picture has gaps above and below: each copies from its own half. Otherwise anything goes.
    const wide = L.rect.x0 <= R + 1 && L.rect.x1 >= w - R - 1, mid = (L.rect.y0 + L.rect.y1) / 2;
    const region = (y) => (!wide ? 0 : y < mid ? 1 : 2);
    const lists = [[], [], []];
    for (let y = R; y < h - R; y++) for (let x = R; x < w - R; x++) {
      const i = y * w + x;
      if (!okSrc[i]) continue;
      lists[0].push(i);
      if (y <= topLimit) lists[1].push(i);
      if (y >= botLimit) lists[2].push(i);
    }
    // The floor copies only from floor: patches much darker or brighter than the floor's middle tone (a tyre, the shadow under the
    // car, a bright light patch) would be laid down as smudges. The wall above keeps them, as a dark door should carry on up.
    const floorOk = new Uint8Array(w * h);
    if (lists[2].length) {
      const tone = (i) => { let s = 0; for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) { const j = (i + dy * w + dx) * 3; s += img[j] * 0.299 + img[j + 1] * 0.587 + img[j + 2] * 0.114; } return s / ((2 * R + 1) ** 2); };
      const tones = lists[2].map(tone), mid = [...tones].sort((a, b) => a - b)[tones.length >> 1];
      const kept = lists[2].filter((i, n) => tones[n] > mid - 30 && tones[n] < mid + 45);
      if (kept.length > 50) lists[2] = kept;
      for (const i of lists[2]) floorOk[i] = 1;
    }
    for (const k of [1, 2]) if (!lists[k].length) lists[k] = lists[0];
    const allowed = (i, reg) => okSrc[i] && (reg === 0 || (reg === 1 ? ((i / w) | 0) <= topLimit : floorOk[i] === 1));

    // Targets: every patch centre whose patch touches an unknown pixel.
    const near = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (!known[y * w + x]) {
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= R && yy < h - R && xx >= R && xx < w - R) near[yy * w + xx] = 1;
      }
    }
    const targets = [];
    for (let i = 0; i < w * h; i++) if (near[i]) targets.push(i);
    const nnf = new Int32Array(w * h).fill(-1), dist = new Float32Array(w * h);

    // Start from the coarser level's matches where there is one, else at random.
    for (const p of targets) {
      const reg = region((p / w) | 0);
      let q = -1;
      if (prev) {
        const x = p % w, y = (p / w) | 0, pq = prev.nnf[(y >> 1) * prev.w + (x >> 1)];
        if (pq >= 0) { const qx = (pq % prev.w) * 2 + (x & 1), qy = ((pq / prev.w) | 0) * 2 + (y & 1); const c = qy * w + qx; if (qx < w && qy < h && allowed(c, reg)) q = c; }
      }
      if (q < 0) { const l = lists[reg]; q = l[(rand() * l.length) | 0]; }
      nnf[p] = q;
    }

    const ssd = (p, q, best) => {
      let d = 0;
      for (let dy = -R; dy <= R; dy++) {
        let a = ((p + dy * w) - R) * 3, b = ((q + dy * w) - R) * 3;
        for (let k = 0; k < (2 * R + 1) * 3; k++, a++, b++) { const e = img[a] - img[b]; d += e * e; }
        if (d > best) return d;
      }
      return d;
    };

    // Vote: each unknown pixel becomes the weighted mean of what the patches over it say, closer matches counting more
    // (all alike when `even`).
    const vote = (even) => {
      let mean = 0;
      for (const p of targets) mean += dist[p];
      mean = mean / targets.length || 1;
      const acc = new Float32Array(w * h * 3), wsum = new Float32Array(w * h);
      for (const p of targets) {
        const wt = even ? 1 : Math.exp(-dist[p] / (2 * mean)), q = nnf[p];
        for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
          const u = p + dy * w + dx;
          if (known[u]) continue;
          const s = q + dy * w + dx;
          acc[u * 3] += wt * img[s * 3]; acc[u * 3 + 1] += wt * img[s * 3 + 1]; acc[u * 3 + 2] += wt * img[s * 3 + 2]; wsum[u] += wt;
        }
      }
      for (let u = 0; u < w * h; u++) if (!known[u] && wsum[u] > 0) for (let c = 0; c < 3; c++) img[u * 3 + c] = acc[u * 3 + c] / wsum[u];
    };

    // A finer level starts from the coarser level's matches, rebuilt from this level's own photo pixels: enlarging the coarse
    // fill instead would hand the search flat blocks to match, and it would copy flat patches onto the floor.
    if (prev) vote(true);

    for (let it = 0; it < iters; it++) {
      for (const p of targets) dist[p] = ssd(p, nnf[p], Infinity);
      // Two PatchMatch passes, forward then backward: take a neighbour's match shifted by one if it fits better, then look around.
      for (let pass = 0; pass < 2; pass++) {
        const dir = pass ? -1 : 1, list = pass ? targets.slice().reverse() : targets;
        for (const p of list) {
          const reg = region((p / w) | 0);
          let q = nnf[p], best = dist[p];
          for (const n of [p - dir, p - dir * w]) {
            if (n < 0 || n >= w * h || !near[n] || nnf[n] < 0) continue;
            const c = nnf[n] + dir * (n === p - dir ? 1 : w);
            if (c > 0 && c < w * h && c !== q && allowed(c, reg)) { const d = ssd(p, c, best); if (d < best) { best = d; q = c; } }
          }
          const qx = q % w, qy = (q / w) | 0;
          for (let rad = prev ? 8 : Math.max(w, h); rad >= 1; rad >>= 1) {
            const cx = Math.round(qx + (rand() * 2 - 1) * rad), cy = Math.round(qy + (rand() * 2 - 1) * rad);
            if (cx < R || cy < R || cx >= w - R || cy >= h - R) continue;
            const c = cy * w + cx;
            if (c !== q && allowed(c, reg)) { const d = ssd(p, c, best); if (d < best) { best = d; q = c; } }
          }
          nnf[p] = q; dist[p] = best;
        }
      }
      vote(false);
    }
    return { w, h, nnf };
  }

  // The first guess at the coarsest level: each gap pixel takes the nearest photo pixel in its column (or row).
  function seed(L) {
    const { w, h, img, known } = L;
    for (let x = 0; x < w; x++) {
      let first = -1, last = -1;
      for (let y = 0; y < h; y++) if (known[y * w + x]) { if (first < 0) first = y; last = y; }
      if (first < 0) continue;
      for (let y = 0; y < h; y++) if (!known[y * w + x]) { const s = (y < first ? first : last) * w + x; for (let c = 0; c < 3; c++) img[(y * w + x) * 3 + c] = img[s * 3 + c]; }
    }
    for (let y = 0; y < h; y++) {
      let first = -1, last = -1;
      for (let x = 0; x < w; x++) if (known[y * w + x]) { if (first < 0) first = x; last = x; }
      if (first < 0) continue;
      for (let x = 0; x < w; x++) if (!known[y * w + x] && (x < first || x > last)) { const s = y * w + (x < first ? first : last); for (let c = 0; c < 3; c++) img[(y * w + x) * 3 + c] = img[s * 3 + c]; }
    }
  }

  // Fill a W x H picture around the photo drawn at `at0` ({left, top, dw, dh}); `boxes0` are the plate blur boxes in card pixels
  // ({x, y, w, h, pts?}). The fill is worked out at `scale` (a plain wall needs no more) and returned full size, with the photo
  // itself drawn on top at full resolution.
  window.fillAround = function (img, at0, W0, H0, boxes0 = [], scale = 0.5) {
    const W = Math.round(W0 * scale), H = Math.round(H0 * scale), k = (v) => v * scale;
    const at = { left: k(at0.left), top: k(at0.top), dw: k(at0.dw), dh: k(at0.dh) };
    const boxes = boxes0.map((b) => ({ x: k(b.x), y: k(b.y), w: k(b.w), h: k(b.h), pts: b.pts?.map((p) => ({ x: k(p.x), y: k(p.y) })) }));
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H });
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, at.left, at.top, at.dw, at.dh);
    for (const b of boxes) {   // blur the plates in the working copy, so nothing readable can be copied
      g.save(); g.beginPath();
      if (b.pts?.length === 4) { b.pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y))); g.closePath(); } else g.rect(b.x, b.y, b.w, b.h);
      g.clip(); g.filter = `blur(${16 * scale}px)`; g.drawImage(img, at.left, at.top, at.dw, at.dh); g.restore();
    }
    const data = g.getImageData(0, 0, W, H).data;
    const rect = { x0: Math.ceil(at.left) + 1, y0: Math.ceil(at.top) + 1, x1: Math.floor(at.left + at.dw) - 1, y1: Math.floor(at.top + at.dh) - 1 };
    const L0 = { w: W, h: H, img: new Float32Array(W * H * 3), known: new Uint8Array(W * H), keep: new Uint8Array(W * H), rect };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, inside = x >= rect.x0 && x < rect.x1 && y >= rect.y0 && y < rect.y1;
      L0.known[i] = inside ? 1 : 0;
      L0.keep[i] = inside && !boxes.some((b) => x >= b.x - 4 && x < b.x + b.w + 4 && y >= b.y - 4 && y < b.y + b.h + 4) ? 1 : 0;
      for (let k = 0; k < 3; k++) L0.img[i * 3 + k] = data[i * 4 + k];
    }
    const levels = [L0];
    while (levels.at(-1).w > 160 && levels.length < ITERS.length) levels.push(down(levels.at(-1)));
    levels.reverse();
    seed(levels[0]);
    const rand = rng(W * 7919 + H + Math.round(at.dw) * 31 + Math.round(at.top));
    let prev = null;
    for (let li = 0; li < levels.length; li++) {
      const L = levels[li];
      if (prev) {   // carry the coarser level's fill up into this level's gaps
        const P = levels[li - 1];
        for (let y = 0; y < L.h; y++) for (let x = 0; x < L.w; x++) {
          const i = y * L.w + x;
          if (L.known[i]) continue;
          const px = Math.min(P.w - 1, x >> 1), py = Math.min(P.h - 1, y >> 1), j = py * P.w + px;
          for (let k = 0; k < 3; k++) L.img[i * 3 + k] = P.img[j * 3 + k];
        }
      }
      prev = complete(L, prev, ITERS[li], rand);
    }
    const out = g.createImageData(W, H);
    for (let i = 0; i < W * H; i++) {
      for (let k = 0; k < 3; k++) out.data[i * 4 + k] = L0.known[i] ? data[i * 4 + k] : L0.img[i * 3 + k];
      out.data[i * 4 + 3] = 255;
    }
    g.putImageData(out, 0, 0);
    const full = Object.assign(document.createElement('canvas'), { width: W0, height: H0 }), f = full.getContext('2d');
    f.imageSmoothingQuality = 'high';
    f.drawImage(c, 0, 0, W0, H0);   // the card draws the photo itself over its own place, so plates stay blurred in this picture
    return full;
  };

  // An auction house's label printed in a top corner of the photo, touching its top edge (the black JU Aichi box): the fill would
  // carry it on up the picture as a dark column, so such a photo keeps plain bands. Returns 'left', 'right' or null.
  window.labelAtTop = function (img, at) {
    const w = Math.round(at.dw * 0.18), h = Math.max(6, Math.round(at.dh * 0.03));
    for (const side of ['right', 'left']) {
      const x = Math.round(side === 'right' ? at.left + at.dw - w : at.left), y = Math.round(at.top);
      const c = Object.assign(document.createElement('canvas'), { width: w, height: h }), g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(img, at.left - x, at.top - y, at.dw, at.dh);
      const d = g.getImageData(0, 0, w, h).data;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 45) dark++;
      if (dark / (w * h) > 0.5) return side;
    }
    return null;
  };
})();

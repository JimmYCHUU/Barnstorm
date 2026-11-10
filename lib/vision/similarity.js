// Structural similarity (SSIM, Wang et al. 2004) between two greyscale images of the same size, mean over 8×8 windows.
// Used to check that a photo Gemini sharpened is still the same photo: a changed car, a moved crop or new detail drawn
// in lowers it. 1 means identical.
const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;

export function ssim(a, b, w, h, win = 8) {
  let total = 0, n = 0;
  for (let y = 0; y + win <= h; y += win / 2) {
    for (let x = 0; x + win <= w; x += win / 2) {
      let ma = 0, mb = 0;
      for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) { const k = (y + j) * w + x + i; ma += a[k]; mb += b[k]; }
      const N = win * win; ma /= N; mb /= N;
      let va = 0, vb = 0, cov = 0;
      for (let j = 0; j < win; j++) for (let i = 0; i < win; i++) {
        const k = (y + j) * w + x + i, da = a[k] - ma, db = b[k] - mb;
        va += da * da; vb += db * db; cov += da * db;
      }
      va /= N - 1; vb /= N - 1; cov /= N - 1;
      total += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
      n++;
    }
  }
  return n ? total / n : 1;
}

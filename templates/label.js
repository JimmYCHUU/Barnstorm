// An auction house's label printed in a top corner of a photo, touching its top edge (the black JU Aichi box). Such a photo is never
// sent to Gemini to have the hall drawn around it (lib/extend.js), as the label would be carried on up the picture, and the photo
// pipeline (lib/vision/photo-pipeline.js) treats it as marked. Returns 'left', 'right' or null.
// (This file held the free content-aware fill until 10 Nov 2026, when Jim found it "so bad": Instagram now has Gemini's hall
// or plain navy bands.)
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

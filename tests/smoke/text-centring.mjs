// Measures, from the rendered pixels, how far each visible control's label is from the control's middle.
// Vertical: the label's baseline is found in a screenshot and its capitals' middle (cap height 0.703em, Segoe UI)
// is compared with the middle of the control's box. Horizontal: for controls that centre their content and have no
// icon (an icon's own side bearing is part of its box), the content's left and right gaps are compared.
import fs from 'node:fs';

const CONTROLS = ['button', '[role=button]', '.theia-button', '.monaco-text-button', '.pebble-tab', '.pebble-chip', '.pebble-setup-chip', '.pebble-status',
    '.pebble-dropdown', '.pebble-segmented button', '.pebble-link-button', '#theia-statusBar .area .element', 'select', '.theia-select-component'];

const COLLECT = `(() => {
  const rows = [];
  for (const el of document.querySelectorAll(${JSON.stringify(CONTROLS.join(','))})) {
    if (!el.getClientRects().length || el.closest('.theia-app-sides, .theia-sidebar-menu')) { continue; }
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    if (r.width < 4 || r.height < 8 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth || cs.visibility === 'hidden' || +cs.opacity === 0) { continue; }
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(el.contains(hit) || hit.contains(el))) { continue; } // covered by a dialog or a menu
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, { acceptNode: n => n.textContent.trim() && n.parentElement.getClientRects().length ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP });
    let tn = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { if (!tn || n.textContent.trim().length > tn.textContent.trim().length) { tn = n; } }
    if (!tn) { continue; }
    const range = document.createRange(); range.selectNodeContents(tn);
    const t = range.getBoundingClientRect(), ts = getComputedStyle(tn.parentElement);
    const b = { top: r.top + parseFloat(cs.borderTopWidth), bottom: r.bottom - parseFloat(cs.borderBottomWidth), left: r.left + parseFloat(cs.borderLeftWidth), right: r.right - parseFloat(cs.borderRightWidth) };
    if (!t.width || t.left < b.left - 1 || t.right > b.right + 1 || t.top + t.height / 2 < b.top || t.top + t.height / 2 > b.bottom) { continue; }
    const row = { label: el.textContent.trim().replace(/\\s+/g, ' ').slice(0, 40), control: el.tagName.toLowerCase() + (el.className ? '.' + String(el.className.baseVal ?? el.className).trim().split(/\\s+/).join('.') : ''),
      box: b, text: { x0: Math.max(t.left, b.left), x1: Math.min(t.right, b.right), top: t.top, bottom: t.bottom, size: parseFloat(ts.fontSize) },
      underlined: ts.textDecorationLine.includes('underline') };
    const icon = el.querySelector('.codicon, svg, .pebble-dot');
    if (!icon && (cs.justifyContent === 'center' || cs.textAlign === 'center' || el.matches('.theia-button, .pebble-chip, .pebble-setup-chip'))) {
      const all = document.createRange(); all.selectNodeContents(el); const c = all.getBoundingClientRect();
      row.dx = +(((c.left - b.left) - (b.right - c.right)) / 2).toFixed(2);
    }
    rows.push(row);
  }
  return JSON.stringify(rows);
})()`;

const PIXELS = `(async (url, rows, k) => {
  const img = new Image(); img.src = url; await img.decode();
  const canvas = document.createElement('canvas'); canvas.width = img.width; canvas.height = img.height;
  const g = canvas.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0);
  for (const r of rows) {
    if (r.underlined) { continue; } // the underline would be read as the baseline
    const x0 = Math.round(r.text.x0 * k), x1 = Math.round(r.text.x1 * k), y0 = Math.round(r.box.top * k), y1 = Math.round(r.box.bottom * k), w = x1 - x0, h = y1 - y0;
    if (w < 2 || h < 4) { continue; }
    const d = g.getImageData(x0, y0, w, h).data, lum = i => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    const t0 = Math.round(r.text.top * k) - y0, t1 = Math.round(r.text.bottom * k) - y0;
    const hist = new Map(); // background: the commonest luminance outside the text's line box
    for (let y = 0; y < h; y++) { if (y < t0 || y >= t1) { for (let x = 0; x < w; x++) { const v = Math.round(lum((y * w + x) * 4) / 4); hist.set(v, (hist.get(v) ?? 0) + 1); } } }
    const bg = [...hist.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] * 4;
    if (Number.isNaN(bg)) { continue; }
    const ink = [];
    for (let y = 0; y < h; y++) { let n = 0; if (y >= t0 - 1 && y <= t1 + 1) { for (let x = 0; x < w; x++) { if (Math.abs(lum((y * w + x) * 4) - bg) > 48) { n++; } } } ink.push(n); }
    const most = Math.max(...ink);
    if (!most) { continue; }
    let base = -1; // the baseline: the last row where the letters are still dense (descenders are sparse)
    for (let y = h - 1; y >= 0; y--) { if (ink[y] >= 0.3 * most) { base = y + 1; break; } }
    r.dy = +((base / k - 0.703 * r.text.size / 2) - h / k / 2).toFixed(2);
  }
  return JSON.stringify(rows);
})`;

/** The controls of the current window, each with `dy` (capitals' middle minus box middle) and, for centred ones, `dx`. */
export async function measureTextCentring(p, scale, file) {
    const rows = JSON.parse(await p.evaluate(COLLECT));
    await p.shot(file);
    const url = `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
    return JSON.parse(await p.evaluate(`${PIXELS}(${JSON.stringify(url)}, ${JSON.stringify(rows)}, ${scale})`));
}

/** The rows more than `limit` CSS pixels off centre, as short descriptions. */
export function offCentre(rows, limit = 1) {
    return rows.filter(r => Math.abs(r.dy ?? 0) > limit || Math.abs(r.dx ?? 0) > limit)
        .map(r => `${r.control} "${r.label}"${Math.abs(r.dy ?? 0) > limit ? ` ${r.dy > 0 ? 'low' : 'high'} by ${Math.abs(r.dy)}px` : ''}${Math.abs(r.dx ?? 0) > limit ? ` ${r.dx > 0 ? 'right' : 'left'} by ${Math.abs(r.dx)}px` : ''}`);
}

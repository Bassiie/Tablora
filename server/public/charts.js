import { $, T, day, esc, t, when } from './core.js';

const W = 340, H = 150, L = 36, R = 10, TOP = 10, B = 22;
/** [column, title, unit, fixed range or null] */
const SERIES = [
  [1, 'Battery', '%', [0, 100]], [2, 'Battery temperature', '°C', null], [3, 'Wifi signal', 'dBm', [-90, -30]], [4, 'Free storage', '%', [0, 100]],
];
const GAP = 40 * 60_000;

/** One small line chart per measurement: they have different units, so they never share an axis. */
export function charts(el, rows) {
  const known = rows.filter((r) => r[1] != null);
  if (known.length < 2) { el.innerHTML = `<p class="dim">${T('Not enough measurements yet. The server records one every 15 minutes.')}</p>`; return; }
  const from = rows[0][0], to = rows.at(-1)[0];
  const x = (at) => L + ((at - from) / (to - from || 1)) * (W - L - R);
  const days = [];
  for (const d = new Date(from); ;) { d.setHours(24, 0, 0, 0); if (d >= to) break; days.push(+d); }
  const drawn = SERIES.filter(([c]) => known.some((r) => r[c] != null)).map(([c, title, unit, range]) => {
    const vals = known.map((r) => r[c]).filter((v) => v != null);
    const [lo, hi] = range || [Math.floor(Math.min(...vals) / 5) * 5 - 5, Math.ceil(Math.max(...vals) / 5) * 5 + 5];
    const y = (v) => TOP + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (H - TOP - B);
    let path = '', prev = 0;
    for (const r of rows) {
      if (r[c] == null) { prev = 0; continue; }
      path += `${prev && r[0] - prev < GAP ? 'L' : 'M'}${x(r[0]).toFixed(1)} ${y(r[c]).toFixed(1)}`;
      prev = r[0];
    }
    const grid = [lo, (lo + hi) / 2, hi].map((v) => `<line class="gridline" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)}</text>`).join('');
    const ticks = days.map((d) => `<text x="${x(d)}" y="${H - 6}" text-anchor="middle">${esc(day(d))}</text>`).join('');
    const name = `${t(title)} (${unit})`;
    return { c, unit, y, html: `<figure><figcaption>${esc(name)}</figcaption><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(name)}">${grid}${ticks}<path class="line" d="${path}"/><line class="cross" y1="${TOP}" y2="${H - B}" visibility="hidden"/><circle class="mark" r="4" visibility="hidden"/></svg><div class="tip" hidden></div></figure>` };
  });
  const cell = (v, unit) => (v == null ? '' : `${v} ${unit}`);
  el.innerHTML = `<div class="charts">${drawn.map((d) => d.html).join('')}</div>
    <details><summary>${T('Show as table')}</summary><div class="scroll log"><table><tr><th>${T('Time')}</th>${SERIES.map(([, title]) => `<th>${T(title)}</th>`).join('')}</tr>${[...rows].reverse().map((r) => `<tr><td>${esc(when(r[0]))}</td>${r[1] == null ? `<td colspan="4">${T('Offline')}</td>` : SERIES.map(([c, , unit]) => `<td>${cell(r[c], unit)}</td>`).join('')}</tr>`).join('')}</table></div></details>`;
  el.querySelectorAll('figure').forEach((f, i) => {
    const { c, unit, y } = drawn[i];
    const svg = $('svg', f), tip = $('.tip', f), cross = $('.cross', f), mark = $('.mark', f);
    const pts = rows.filter((r) => r[c] != null);
    const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); mark.setAttribute('visibility', 'hidden'); };
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('pointermove', (e) => {
      const box = svg.getBoundingClientRect();
      const at = from + (((e.clientX - box.left) / box.width) * W - L) / (W - L - R) * (to - from);
      const r = pts.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a));
      for (const k of ['x1', 'x2']) cross.setAttribute(k, x(r[0]));
      mark.setAttribute('cx', x(r[0]));
      mark.setAttribute('cy', y(r[c]));
      cross.setAttribute('visibility', 'visible');
      mark.setAttribute('visibility', 'visible');
      tip.textContent = `${when(r[0])}: ${r[c]} ${unit}`;
      tip.hidden = false;
    });
  });
}

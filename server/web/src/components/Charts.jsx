import { useState } from 'react';
import { Box, Typography } from '@mui/material';
import { clock, date, day, msg, t, when } from '../i18n.js';
import { Collapsible } from './Collapsible.jsx';
import { DataTable, Dim } from './ui.jsx';

const W = 340, H = 150, L = 36, R = 10, TOP = 10, B = 22;
/** [column, title, unit, fixed range or null] */
const SERIES = [
  [1, msg('Battery'), '%', [0, 100]], [2, msg('Battery temperature'), '°C', null], [3, msg('Wifi signal'), 'dBm', [-90, -30]], [4, msg('Free storage'), '%', [0, 100]],
];
const GAP = 40 * 60_000;

/** Round numbers around the values, for the axis. */
function around(vals) {
  const [min, max] = [Math.min(...vals), Math.max(...vals)];
  const wide = Math.max(max - min, Math.abs(max) * 0.02, 0.1);
  const step = 10 ** Math.floor(Math.log10(wide)) * (wide / 10 ** Math.floor(Math.log10(wide)) > 5 ? 2 : 1);
  const [lo, hi] = [Math.floor(min / step - 0.5) * step, Math.ceil(max / step + 0.5) * step];
  return [min >= 0 ? Math.max(0, lo) : lo, hi];
}

/** Times on the axis, never more than fit: [time, text]. */
function ticks(from, to) {
  const short = to - from < 36 * 3600_000;
  const all = [];
  for (const d = new Date(from); ;) {
    if (short) d.setHours(d.getHours() + 1, 0, 0, 0);
    else d.setHours(24, 0, 0, 0);
    if (d >= to) break;
    all.push(+d);
  }
  const show = short ? clock : all.length > 8 ? date : day;
  return all.filter((_, i) => i % Math.ceil(all.length / 8) === 0).map((at) => [at, show(at)]);
}

/** Line chart of `rows` as [time, value, ...]. A longer time than `gap` between two values is a hole in the line. `show` writes the time of a value. */
export function Chart({ rows, series: [c, title, unit, range], gap = GAP, show = when }) {
  const [near, setNear] = useState(null);
  const pts = rows.filter((r) => r[c] != null);
  const from = rows[0][0], to = rows.at(-1)[0];
  const vals = pts.map((r) => r[c]);
  const [lo, hi] = range || around(vals);
  const x = (at) => L + ((at - from) / (to - from || 1)) * (W - L - R);
  const y = (v) => TOP + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * (H - TOP - B);
  const label = (v) => Number(v.toFixed(hi - lo < 5 ? 2 : hi - lo < 20 ? 1 : 0));
  let path = '', prev = 0;
  for (const r of rows) {
    if (r[c] == null) { prev = 0; continue; }
    path += `${prev && r[0] - prev < gap ? 'L' : 'M'}${x(r[0]).toFixed(1)} ${y(r[c]).toFixed(1)}`;
    prev = r[0];
  }
  const move = (e) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = from + ((((e.clientX - box.left) / box.width) * W - L) / (W - L - R)) * (to - from);
    setNear(pts.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a)));
  };
  const name = unit ? `${title} (${unit})` : title;
  return (
    <Box component="figure" sx={{ m: 0 }}>
      <Box component="figcaption" sx={{ display: 'flex', justifyContent: 'space-between' }}>
        <Typography variant="body2" color="textSecondary">{name}</Typography>
        {near && <Typography variant="body2">{show(near[0])}: {near[c]} {unit}</Typography>}
      </Box>
      <Box component="svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={name} onPointerMove={move} onPointerLeave={() => setNear(null)}
        sx={{ display: 'block', width: '100%', '& text': { fontSize: 11, fill: 'var(--mui-palette-text-secondary)' }, '& .grid': { stroke: 'var(--mui-palette-divider)' }, '& .line': { fill: 'none', stroke: 'var(--mui-palette-primary-main)', strokeWidth: 2, strokeLinejoin: 'round', strokeLinecap: 'round' }, '& .cross': { stroke: 'var(--mui-palette-text-secondary)' }, '& .mark': { fill: 'var(--mui-palette-primary-main)', stroke: 'var(--mui-palette-background-paper)', strokeWidth: 2 } }}>
        {[lo, (lo + hi) / 2, hi].map((v) => <g key={v}><line className="grid" x1={L} x2={W - R} y1={y(v)} y2={y(v)} /><text x={L - 6} y={y(v) + 4} textAnchor="end">{label(v)}</text></g>)}
        {ticks(from, to).map(([at, text]) => <text key={at} x={x(at)} y={H - 6} textAnchor="middle">{text}</text>)}
        <path className="line" d={path} />
        {near && <><line className="cross" x1={x(near[0])} x2={x(near[0])} y1={TOP} y2={H - B} /><circle className="mark" r="4" cx={x(near[0])} cy={y(near[c])} /></>}
      </Box>
    </Box>
  );
}

/** One small line chart per measurement: they have different units, so they never share an axis. */
export function Charts({ rows }) {
  const known = rows.filter((r) => r[1] != null);
  if (known.length < 2) return <Dim>{t('Not enough measurements yet. The server records one every 15 minutes.')}</Dim>;
  const cell = (v, unit) => (v == null ? '' : `${v} ${unit}`);
  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 3 }}>
        {SERIES.filter(([c]) => known.some((r) => r[c] != null)).map(([c, title, ...s]) => <Chart key={c} rows={rows} series={[c, t(title), ...s]} />)}
      </Box>
      <Collapsible title={t('Show as table')}>
        <DataTable sx={{ maxHeight: 360 }} head={[t('Time'), ...SERIES.map(([, title]) => t(title))]}
          rows={[...rows].reverse().map((r) => ({ key: r[0], cells: [when(r[0]), ...SERIES.map(([c, , unit], i) => (r[1] == null ? (i ? '' : t('Offline')) : cell(r[c], unit)))] }))} />
      </Collapsible>
    </>
  );
}

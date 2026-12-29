import { useEffect, useRef, useState } from 'react';
import { Box, IconButton, Link, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import Remove from '@mui/icons-material/Remove';
import { t } from '../i18n.js';

const TILE = 256, HEIGHT = 380, MIN = 2, MAX = 19;

/** Position in pixels on the map of the whole world (Web Mercator). */
const project = ({ lat, lon }, zoom) => {
  const world = TILE * 2 ** zoom;
  const sin = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [((lon + 180) / 360) * world, (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * world];
};
const unproject = (x, y, zoom) => {
  const world = TILE * 2 ** zoom;
  return { lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / world))) * 180) / Math.PI, lon: ((((x / world) % 1) + 1) % 1) * 360 - 180 };
};
const metersPerPixel = (lat, zoom) => (156543.034 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;

/** The closest view that contains all points. The center is kept as a part of the world, so it does not depend on the zoom. */
function fit(points, width) {
  if (!points.length) return { zoom: MIN, x: 0.5, y: 0.4 };
  let zoom = 17;
  for (; ; zoom--) {
    const at = points.map((p) => project(p, zoom));
    const [x, y] = [0, 1].map((i) => at.reduce(([lo, hi], p) => [Math.min(lo, p[i]), Math.max(hi, p[i])], [Infinity, -Infinity]));
    if (zoom === MIN || (x[1] - x[0] < width - 60 && y[1] - y[0] < HEIGHT - 60)) {
      const world = TILE * 2 ** zoom;
      return { zoom, x: (x[0] + x[1]) / 2 / world, y: (y[0] + y[1]) / 2 / world };
    }
  }
}

/** Opposite corners around a circle. */
export const corners = ({ lat, lon, radius }) => {
  const up = radius / 111_320, aside = up / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  return [{ lat: lat - up, lon: lon - aside }, { lat: lat + up, lon: lon + aside }];
};

/**
 * The points (newest first) and areas on tiles of OpenStreetMap. Only used if an administrator turned that on. `focus` are the points that have
 * to be in view, and `onPick` gets the position of a click.
 */
export function TileMap({ points = [], areas = [], focus = points, onPick, label = t('Map with the positions of the tablet') }) {
  const box = useRef(null);
  const drag = useRef(null);
  const [width, setWidth] = useState(0);
  const [moved, setMoved] = useState(null); // follows the points until somebody moves the map
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const seen = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)));
    seen.observe(box.current);
    return () => seen.disconnect();
  }, []);

  const view = moved || fit(focus, width || 600);
  const { zoom } = view;
  const count = 2 ** zoom;
  const left = Math.round(view.x * count * TILE - width / 2), top = Math.round(view.y * count * TILE - HEIGHT / 2);
  const tiles = [];
  if (width) {
    for (let x = Math.floor(left / TILE); x * TILE < left + width; x++) {
      for (let y = Math.max(0, Math.floor(top / TILE)); y < count && y * TILE < top + HEIGHT; y++) tiles.push([x, y]);
    }
  }
  const place = (p) => { const [x, y] = project(p, zoom); return [x - left, y - top]; };
  const [now] = points;
  const [cx, cy] = now ? place(now) : [];
  const zoomTo = (to) => setMoved({ ...view, zoom: Math.max(MIN, Math.min(MAX, to)) });

  return (
    <Box>
      <Box ref={box} sx={{ position: 'relative', height: HEIGHT, overflow: 'hidden', borderRadius: 1, bgcolor: 'action.hover', cursor: onPick ? 'crosshair' : 'grab', touchAction: 'none', userSelect: 'none' }}
        onPointerDown={(e) => { drag.current = { x: e.clientX, y: e.clientY, view }; e.currentTarget.setPointerCapture(e.pointerId); }}
        onPointerMove={(e) => {
          const from = drag.current;
          if (from) setMoved({ zoom, x: from.view.x - (e.clientX - from.x) / (count * TILE), y: Math.max(0, Math.min(1, from.view.y - (e.clientY - from.y) / (count * TILE))) });
        }}
        onPointerUp={(e) => {
          const from = drag.current;
          drag.current = null;
          if (!onPick || !from || Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4) return;
          const rect = e.currentTarget.getBoundingClientRect();
          onPick(unproject(left + e.clientX - rect.left, top + e.clientY - rect.top, zoom));
        }} onPointerCancel={() => { drag.current = null; }}>
        {/* The page sends no referrer anywhere; OpenStreetMap requires one, so it gets the address of this server without the rest. */}
        {tiles.map(([x, y]) => (
          <img key={`${zoom}/${x}/${y}`} alt="" draggable={false} referrerPolicy="origin" src={`https://tile.openstreetmap.org/${zoom}/${((x % count) + count) % count}/${y}.png`} width={TILE} height={TILE}
            style={{ position: 'absolute', left: x * TILE - left, top: y * TILE - top }} onError={() => setFailed(true)} onLoad={() => setFailed(false)} />
        ))}
        <Box component="svg" role="img" aria-label={label} width={width} height={HEIGHT} sx={{ position: 'absolute', left: 0, top: 0, color: '#0b57d0' }}>
          {areas.map((a) => {
            const [x, y] = place(a);
            return (
              <g key={a.id} fill="#b3261e" stroke="#b3261e">
                <circle cx={x} cy={y} r={a.radius / metersPerPixel(a.lat, zoom)} fillOpacity="0.1" strokeOpacity="0.8" strokeWidth="2" />
                <text x={x} y={y} textAnchor="middle" fontSize="13" fontWeight="500" stroke="#fff" strokeWidth="3" paintOrder="stroke">{a.name}</text>
              </g>
            );
          })}
          <polyline points={points.map((p) => place(p).map((v) => v.toFixed(1)).join()).join(' ')} fill="none" stroke="currentColor" strokeWidth="2" strokeOpacity="0.7" />
          {points.slice(1).map((p, i) => { const [x, y] = place(p); return <circle key={i} cx={x} cy={y} r="3" fill="currentColor" />; })}
          {now && <circle cx={cx} cy={cy} r={now.accuracy / metersPerPixel(now.lat, zoom)} fill="currentColor" fillOpacity="0.15" stroke="currentColor" strokeOpacity="0.4" />}
          {now && <circle cx={cx} cy={cy} r="7" fill="currentColor" stroke="#fff" strokeWidth="2" />}
        </Box>
        <Box sx={{ position: 'absolute', top: 8, right: 8, display: 'grid', gap: 0.5 }} onPointerDown={(e) => e.stopPropagation()}>
          {[[Add, t('Zoom in'), 1], [Remove, t('Zoom out'), -1]].map(([Icon, label, step]) => (
            <IconButton key={step} size="small" aria-label={label} title={label} disabled={zoom + step > MAX || zoom + step < MIN} onClick={() => zoomTo(zoom + step)} sx={{ '&, &:hover, &.Mui-disabled': { bgcolor: 'background.paper' }, boxShadow: 1 }}><Icon fontSize="small" /></IconButton>
          ))}
        </Box>
        <Typography variant="caption" onPointerDown={(e) => e.stopPropagation()} sx={{ position: 'absolute', right: 0, bottom: 0, px: 0.75, bgcolor: 'background.paper' }}>
          © <Link href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</Link>
        </Typography>
      </Box>
      {failed && <Typography variant="body2" color="textSecondary" sx={{ mt: 0.5 }}>{t('The map does not load. Reload the page, or check the internet connection of this browser.')}</Typography>}
    </Box>
  );
}

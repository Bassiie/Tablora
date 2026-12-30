import { useEffect, useRef, useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, Popover, Tooltip, createSvgIcon } from '@mui/material';
import BlackIcon from '@mui/icons-material/VisibilityOff';
import Lock from '@mui/icons-material/LockOutlined';
import LockOpen from '@mui/icons-material/LockOpenOutlined';
import MoreVert from '@mui/icons-material/MoreVert';
import ScreenOff from '@mui/icons-material/PowerSettingsNew';
import ScreenOn from '@mui/icons-material/LightModeOutlined';
import Restart from '@mui/icons-material/RestartAlt';
import Images from '@mui/icons-material/BurstMode';
import Video from '@mui/icons-material/Videocam';
import { act, run } from '../../api.js';
import { Code, Dim, Field, Note, Page, Row, RunButton, Section } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { imagesOnly, send, watchAgain, watchScreen } from '../../session.js';
import { ask, may, useDb } from '../../store.js';
import { painter, videoSupport } from '../../video.js';
import { UnlockFields, restartQuestion } from './Overview.jsx';

const KEYS = { Enter: 'enter', Backspace: 'backspace', Delete: 'delete', Tab: 'tab', Escape: 'back', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const pressKey = (key) => send({ type: 'input.key', args: { key } });
const typeText = (text) => send({ type: 'input.text', args: { text } });

/** The buttons as Android draws them. */
const BackIcon = createSvgIcon(<path d="M17 4.5v15L4.5 12z" />, 'AndroidBack');
const HomeIcon = createSvgIcon(<circle cx="12" cy="12" r="7.5" />, 'AndroidHome');
const RecentsIcon = createSvgIcon(<rect x="5" y="5" width="14" height="14" rx="2" />, 'AndroidRecents');

/** Position on the canvas, from 0 to 1. */
const position = (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const clamp = (v) => Math.min(1, Math.max(0, v));
  return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
};

/** The text only exists in this form; it is not stored anywhere. */
function Clipboard({ d }) {
  const [text, setText] = useState('');
  if (!d.info.features?.includes('clipboard')) return null;
  return (
    <Section title={t('Clipboard')}>
      {d.config && !d.config.remoteClipboard ? <Dim small>{t('Turned off. You can allow the clipboard under Settings, Remote management.')}</Dim> : (
        <>
          <Field label={t('Text')} multiline minRows={2} maxRows={10} fullWidth value={text} onChange={(e) => setText(e.target.value)} htmlInput={{ maxLength: 50000 }} help={t('The tablet hides the preview of a text that you send. Texts that an app marked as secret cannot be fetched.')} />
          <Row>
            <RunButton disabled={!d.online || !text} ok={t('The text is on the clipboard of the tablet')} onRun={() => act(d.id, 'clipboard.set', { text })}>{t('Send to tablet')}</RunButton>
            <RunButton disabled={!d.online} onRun={async () => setText((await act(d.id, 'clipboard.get')).data)}>{t('Get from tablet')}</RunButton>
          </Row>
        </>
      )}
    </Section>
  );
}

function UnlockDialog({ d, onClose }) {
  const [minutes, setMinutes] = useState(15);
  const unlock = () => { onClose(); run(() => act(d.id, 'unlock', { minutes }), t('Kiosk unlocked')); };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="xs" aria-labelledby="unlock-title">
      <DialogTitle id="unlock-title">{t('Kiosk off')}</DialogTitle>
      <DialogContent>
        <Page>
          <UnlockFields minutes={minutes} onChange={setMinutes} />
          <Dim small>{t('Everyone at the tablet can then use all of Android.')}</Dim>
        </Page>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button variant="text" onClick={onClose}>{t('Cancel')}</Button>
        <Button variant="contained" onClick={unlock}>{t('Unlock kiosk')}</Button>
      </DialogActions>
    </Dialog>
  );
}

/** Opens at the button, or where the screen was right-clicked. */
function ActionMenu({ d, at, onClose, onUnlock }) {
  const db = useDb();
  const { black, unlocked } = d.state;
  const canBlack = d.info.features?.includes('blackScreen');
  const kiosk = d.config?.kiosk;
  const item = (Icon, label, disabled, onRun, why) => (
    <MenuItem key={label} disabled={disabled || !d.online} onClick={() => { onClose(); onRun(); }}>
      <ListItemIcon><Icon fontSize="small" /></ListItemIcon><ListItemText primary={label} secondary={why} />
    </MenuItem>
  );
  const go = (action, args) => () => run(() => act(d.id, action, args));
  const restart = async () => {
    if (await ask(restartQuestion(d), { action: t('Restart tablet'), danger: true })) run(() => act(d.id, 'reboot'), t('Tablet is restarting'));
  };
  const noKiosk = kiosk ? undefined : t('Kiosk mode is off in the settings');
  return (
    <Menu open={!!at} onClose={onClose} {...(at?.element ? { anchorEl: at.element } : { anchorReference: 'anchorPosition', anchorPosition: at || { top: 0, left: 0 } })}>
      {may(db, 'config') && [
        item(Lock, t('Kiosk on'), !kiosk || !unlocked, go('relock'), noKiosk),
        item(LockOpen, t('Kiosk off'), !kiosk || unlocked, onUnlock, noKiosk),
        <Divider key="line" />,
      ]}
      {may(db, 'control') && [
        item(ScreenOn, t('Screen on'), false, go('screen', { on: true })),
        item(ScreenOff, t('Screen off'), false, go('screen', { on: false })),
      ]}
      {item(BlackIcon, black ? t('End black screen') : t('Black screen'), !canBlack, go('screen.black', { on: !black }), canBlack ? undefined : t('Needs Android 14 and the latest MDM app'))}
      {may(db, 'control') && [<Divider key="restart-line" />, item(Restart, t('Restart tablet'), false, restart)]}
    </Menu>
  );
}

/** An icon for the way the screen comes in; a click tells why, and what is needed for the smooth one. `way` is null until something was shown; `broken` when this browser gave up on the video. */
function Way({ d, way, broken }) {
  const [anchor, setAnchor] = useState(null);
  const [supported, setSupported] = useState(true);
  useEffect(() => { videoSupport().then((v) => setSupported(!!v)); }, []);
  const { video, videoError, black } = d.state;
  const permission = video === 'permission' || video === 'refused';
  const needed = permission && d.online && supported && !broken && way !== 'video';
  if (!way && !needed) return null;
  const why = !d.info.features?.includes('screenVideo') ? t('Update the MDM app for smooth video.')
    : d.config && !d.config.remoteVideo ? t('Smooth video is turned off in the settings, under Remote management.')
      : !window.isSecureContext ? t('Browsers only show the smooth video over https.')
        : !supported || broken ? t('This browser cannot show the smooth video.')
          : black ? t('Smooth video returns after the black screen.')
            : video === 'failed' ? t('The tablet cannot make the smooth video: {reason}', { reason: videoError || '?' })
              : video === 'asking' ? t('Android now asks for permission at the tablet. Only somebody there can approve it; the back key cancels it.')
                : t('Smooth video is about to start, or somebody else is watching with a browser that cannot show it.');
  const label = way === 'video' ? t('Smooth video') : t('Separate images, about 3 per second.');
  const Icon = way === 'video' ? Video : Images;
  return (
    <>
      <Tooltip title={label}><IconButton size="small" color={needed ? 'warning' : 'default'} aria-label={label} aria-haspopup="dialog" onClick={(e) => setAnchor(e.currentTarget)}><Icon fontSize="small" /></IconButton></Tooltip>
      <Popover open={!!anchor} anchorEl={anchor} onClose={() => setAnchor(null)} anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }} slotProps={{ paper: { sx: { p: 2, maxWidth: 480 }, 'aria-label': label } }}>
        {!needed ? <Dim small>{label} {way !== 'video' && why}</Dim> : (
          <Page>
            <Dim small>
              {video === 'refused' ? t('Smooth video was not approved at the tablet.') : t('You see about 3 images per second. For smooth video, Android needs a permission once.')}{' '}
              {t('Somebody at the tablet can approve it, until the tablet locks or restarts. Or give it for good over USB, and open this tab again:')}
            </Dim>
            <Code>adb shell appops set nl.tablora.agent PROJECT_MEDIA allow</Code>
            <Box><RunButton size="small" onRun={() => act(d.id, 'screen.video')}>{t('Ask at the tablet')}</RunButton></Box>
          </Page>
        )}
      </Popover>
    </>
  );
}

export function Screen({ d }) {
  const [way, setWay] = useState(null);
  const [broken, setBroken] = useState(false);
  const [menu, setMenu] = useState(null); // { element } or { top, left }
  const [unlocking, setUnlocking] = useState(false);
  const canvas = useRef(null);
  const touch = useRef(null); // { points, start } while the pointer is down; { points, at, timer } if the tablet follows it live
  const live = d.info.features?.includes('liveTouch');
  useEffect(() => {
    let end = null;
    let gone = false;
    videoSupport().then((ways) => {
      if (gone) return;
      const paint = painter({
        canvas: () => canvas.current, ways, way: setWay, again: watchAgain,
        seen: (n) => send({ type: 'watch.seen', n }),
        failed: () => { setBroken(true); imagesOnly(); },
      });
      const stop = watchScreen(d.id, !!ways, paint.draw);
      end = () => { stop(); paint.close(); };
    });
    return () => { gone = true; end?.(); };
  }, [d.id]);

  // The wheel becomes a swipe of the same distance. What is turned during a swipe goes into the next one, because Android does one at a time.
  useEffect(() => {
    const c = canvas.current;
    const turned = { x: 0, y: 0, at: null, timer: null };
    const swipe = () => {
      turned.timer = null;
      const [x, y] = [turned.x, turned.y];
      if (touch.current) return Object.assign(turned, { x: 0, y: 0 });
      if (Math.hypot(x, y) < 0.02) return; // too little to notice; it counts for the next one
      // From the edge a swipe would open the panels of Android, so it stays away from there.
      const inside = (v) => Math.min(0.88, Math.max(0.12, v));
      const [from, to] = [[], []];
      [x, y].forEach((d, i) => {
        from[i] = inside(turned.at[i]);
        if (inside(from[i] - d) !== from[i] - d) from[i] = inside(d > 0 ? Math.max(from[i], 0.12 + d) : Math.min(from[i], 0.88 + d));
        to[i] = inside(from[i] - d);
      });
      const ms = Math.round(Math.min(400, 150 + Math.hypot(from[0] - to[0], from[1] - to[1]) * 500));
      send({ type: 'input.path', args: { points: [from, to], ms } });
      Object.assign(turned, { x: x - (from[0] - to[0]), y: y - (from[1] - to[1]) });
      turned.timer = setTimeout(swipe, ms + 60);
    };
    const wheel = (e) => {
      if (e.ctrlKey || touch.current) return; // zooming the browser, or dragging
      e.preventDefault();
      const r = c.getBoundingClientRect();
      const unit = [1, 16, r.height * 0.8][e.deltaMode] ?? 1; // pixels, lines or pages
      const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY, 0] : [e.deltaX, e.deltaY];
      const add = (sum, d) => Math.min(2, Math.max(-2, sum + d)); // does not go on for long after the wheel stopped
      Object.assign(turned, { x: add(turned.x, (dx * unit) / r.width), y: add(turned.y, (dy * unit) / r.height), at: position({ currentTarget: c, clientX: e.clientX, clientY: e.clientY }) });
      turned.timer ??= setTimeout(swipe, 40);
    };
    c.addEventListener('wheel', wheel, { passive: false }); // React listens passively, and then the page scrolls along
    return () => { c.removeEventListener('wheel', wheel); clearTimeout(turned.timer); };
  }, [d.id]);

  const down = (e) => {
    if (e.button !== 0) return; // the right button opens the menu
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    if (live) {
      const [x, y] = position(e);
      send({ type: 'input.down', args: { x, y } });
      touch.current = { points: [], at: e.timeStamp };
    } else touch.current = { points: [position(e)], start: e.timeStamp };
  };
  const flush = (to) => {
    clearTimeout(to.timer);
    to.timer = null;
    const now = performance.now(); // the same clock as the time of an event
    if (to.points.length) send({ type: 'input.move', args: { points: to.points, ms: Math.round(now - to.at) } });
    Object.assign(to, { points: [], at: now });
  };
  const move = (e) => {
    const to = touch.current;
    if (!to || to.points.length >= 200) return;
    to.points.push(position(e));
    if (live) to.timer ??= setTimeout(flush, 16, to);
  };
  const up = (e) => {
    const to = touch.current;
    if (!to) return;
    touch.current = null;
    if (live) {
      flush(to);
      return send({ type: 'input.up', args: {} });
    }
    const { points, start } = to;
    points.push(position(e));
    const [a, b] = [points[0], points.at(-1)];
    const ms = Math.round(e.timeStamp - start);
    const moved = points.some((p) => Math.hypot(p[0] - a[0], p[1] - a[1]) > 0.01);
    if (!moved && ms < 350) send({ type: 'input.tap', args: { x: b[0], y: b[1] } });
    else send({ type: 'input.path', args: { points: moved ? points : [a], ms: Math.min(5000, Math.max(80, ms)) } });
  };
  const key = (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (KEYS[e.key]) pressKey(KEYS[e.key]);
    else if ([...e.key].length === 1) typeText(e.key);
    else return;
    e.preventDefault();
  };
  const context = (e) => {
    e.preventDefault();
    if (e.nativeEvent.pointerType !== 'touch') setMenu({ top: e.clientY, left: e.clientX }); // a long press belongs to the tablet
  };
  return (
    <Page>
      <Row>
        <Button startIcon={<BackIcon />} onClick={() => pressKey('back')}>{t('Back key')}</Button>
        <Button startIcon={<HomeIcon />} onClick={() => pressKey('home')}>{t('Home key')}</Button>
        <Button startIcon={<RecentsIcon />} onClick={() => pressKey('recents')}>{t('Recent apps')}</Button>
        <Button endIcon={<MoreVert />} aria-haspopup="menu" aria-expanded={!!menu} onClick={(e) => setMenu({ element: e.currentTarget })}>{t('Actions')}</Button>
        <Way d={d} way={way} broken={broken} />
        <Dim small>{t('Click, drag, hold or scroll; right-click for the actions. You can type once a text field on the tablet is active.')}</Dim>
      </Row>
      {d.state.black && <Note>{t('The tablet shows a black screen and does not react to touch. You still see and operate what is behind it. It ends by itself when you leave this page or do nothing for 15 minutes.')}</Note>}
      <Box component="canvas" ref={canvas} tabIndex={0} width={1280} height={800} aria-label={t('Screen of {name}', { name: d.name })}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={(e) => { if (live) up(e); touch.current = null; }} onContextMenu={context} onKeyDown={key} onPaste={(e) => typeText(e.clipboardData.getData('text'))}
        sx={{ display: 'block', maxWidth: '100%', maxHeight: '72vh', alignSelf: 'center', bgcolor: '#000', borderRadius: 1, touchAction: 'none', cursor: 'crosshair', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }} />
      <Clipboard d={d} />
      <ActionMenu d={d} at={menu} onClose={() => setMenu(null)} onUnlock={() => setUnlocking(true)} />
      {unlocking && <UnlockDialog d={d} onClose={() => setUnlocking(false)} />}
    </Page>
  );
}

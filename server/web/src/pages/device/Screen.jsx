import { useEffect, useRef, useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, ListItemIcon, ListItemText, Menu, MenuItem, createSvgIcon } from '@mui/material';
import BlackIcon from '@mui/icons-material/VisibilityOff';
import Lock from '@mui/icons-material/LockOutlined';
import LockOpen from '@mui/icons-material/LockOpenOutlined';
import MoreVert from '@mui/icons-material/MoreVert';
import ScreenOff from '@mui/icons-material/PowerSettingsNew';
import ScreenOn from '@mui/icons-material/LightModeOutlined';
import { act, run } from '../../api.js';
import { Dim, Field, Note, Page, Row, RunButton, Section } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { send, watchScreen } from '../../session.js';
import { may, useDb } from '../../store.js';
import { UnlockFields } from './Overview.jsx';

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
    </Menu>
  );
}

export function Screen({ d }) {
  const [menu, setMenu] = useState(null); // { element } or { top, left }
  const [unlocking, setUnlocking] = useState(false);
  const canvas = useRef(null);
  const touch = useRef(null); // { points, start } while the pointer is down
  useEffect(() => watchScreen(d.id, async (data) => {
    const img = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
    const c = canvas.current;
    if (c) {
      if (c.width !== img.width || c.height !== img.height) { c.width = img.width; c.height = img.height; }
      c.getContext('2d').drawImage(img, 0, 0);
    }
    img.close();
  }), [d.id]);

  const down = (e) => {
    if (e.button !== 0) return; // the right button opens the menu
    e.currentTarget.setPointerCapture(e.pointerId);
    e.currentTarget.focus();
    touch.current = { points: [position(e)], start: e.timeStamp };
  };
  const move = (e) => { if (touch.current?.points.length < 200) touch.current.points.push(position(e)); };
  const up = (e) => {
    if (!touch.current) return;
    const { points, start } = touch.current;
    touch.current = null;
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
        <Dim small>{t('Click, drag or hold; right-click for the actions. You can type once a text field on the tablet is active.')}</Dim>
      </Row>
      {d.state.black && <Note>{t('The tablet shows a black screen and does not react to touch. You still see and operate what is behind it. It ends by itself when you leave this page or do nothing for 15 minutes.')}</Note>}
      <Box component="canvas" ref={canvas} tabIndex={0} width={1280} height={800} aria-label={t('Screen of {name}', { name: d.name })}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { touch.current = null; }} onContextMenu={context} onKeyDown={key} onPaste={(e) => typeText(e.clipboardData.getData('text'))}
        sx={{ display: 'block', maxWidth: '100%', maxHeight: '72vh', alignSelf: 'center', bgcolor: '#000', borderRadius: 1, touchAction: 'none', cursor: 'crosshair', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }} />
      <Clipboard d={d} />
      <ActionMenu d={d} at={menu} onClose={() => setMenu(null)} onUnlock={() => setUnlocking(true)} />
      {unlocking && <UnlockDialog d={d} onClose={() => setUnlocking(false)} />}
    </Page>
  );
}

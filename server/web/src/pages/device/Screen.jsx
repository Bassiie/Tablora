import { useEffect, useRef, useState } from 'react';
import { Box, Button } from '@mui/material';
import { act } from '../../api.js';
import { Dim, Field, Note, Page, Row, RunButton, Section } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { send, watchScreen } from '../../session.js';

const KEYS = { Enter: 'enter', Backspace: 'backspace', Delete: 'delete', Tab: 'tab', Escape: 'back', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
const pressKey = (key) => send({ type: 'input.key', args: { key } });
const typeText = (text) => send({ type: 'input.text', args: { text } });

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

export function Screen({ d }) {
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
  const { black } = d.state;
  const canBlack = d.info.features?.includes('blackScreen');
  return (
    <Page>
      <Row>
        <Button onClick={() => pressKey('back')}>{t('Back key')}</Button>
        <Button onClick={() => pressKey('home')}>{t('Home key')}</Button>
        <Button onClick={() => pressKey('recents')}>{t('Recent apps')}</Button>
        <RunButton onRun={() => act(d.id, 'screen', { on: true })}>{t('Screen on')}</RunButton>
        <RunButton disabled={!canBlack || !d.online} onRun={() => act(d.id, 'screen.black', { on: !black })}>{black ? t('End black screen') : t('Black screen')}</RunButton>
        <Dim small>{t('Click, drag or hold. You can type once a text field on the tablet is active.')}</Dim>
      </Row>
      {black ? <Note>{t('The tablet shows a black screen and does not react to touch. You still see and operate what is behind it. It ends by itself when you leave this page or do nothing for 15 minutes.')}</Note>
        : !canBlack && <Dim small>{t('A black screen on the tablet while you work needs Android 14 and the latest MDM app.')}</Dim>}
      <Box component="canvas" ref={canvas} tabIndex={0} width={1280} height={800} aria-label={t('Screen of {name}', { name: d.name })}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { touch.current = null; }} onKeyDown={key} onPaste={(e) => typeText(e.clipboardData.getData('text'))}
        sx={{ display: 'block', maxWidth: '100%', maxHeight: '72vh', alignSelf: 'center', bgcolor: '#000', borderRadius: 1, touchAction: 'none', cursor: 'crosshair', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 } }} />
      <Clipboard d={d} />
    </Page>
  );
}

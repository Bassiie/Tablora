import { useState } from 'react';
import { Box, Typography } from '@mui/material';
import { act } from '../../api.js';
import { Check, Dim, Field, Row, RunButton, Section } from '../../components/ui.jsx';
import { t, when } from '../../i18n.js';

function status(m) {
  switch (m.state) {
    case 'read': return t('Read {time}', { time: when(m.readAt) });
    case 'dismissed': return t('Closed without confirming {time}', { time: when(m.dismissedAt) });
    case 'delivered': return `${t('Delivered {time}', { time: when(m.deliveredAt) })}${m.receipt ? '' : `. ${t('The app on this tablet is too old to report whether it was read.')}`}`;
    case 'sending': return t('Being sent');
    case 'waiting': return t('Waits until the tablet connects');
    default: return `${t('Not delivered')}${m.error ? `: ${t(m.error)}` : ''}`;
  }
}

export function Messages({ d }) {
  const [text, setText] = useState('');
  const [top, setTop] = useState(false);
  return (
    <Section title={t('Message')}>
      <Field label={t('Text')} value={text} onChange={(e) => setText(e.target.value)} htmlInput={{ maxLength: 1000 }} />
      <Check label={t('Show on top of everything')} help={t('Otherwise it is a normal notification. In a locked kiosk messages are always on top.')} checked={top} onChange={(e) => setTop(e.target.checked)} />
      <Row>
        <RunButton ok={t('Sent')} onRun={() => act(d.id, 'message', { text, top })}>{t('Show')}</RunButton>
        <RunButton ok={t('Sent')} onRun={() => act(d.id, 'speak', { text })}>{t('Speak')}</RunButton>
      </Row>
      {d.messages?.length > 0 && (
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, maxHeight: 360, overflowY: 'auto' }}>
          {d.messages.map((m) => (
            <Box component="li" key={m.id} sx={{ py: 1, borderTop: 1, borderColor: 'divider' }}>
              <Typography variant="body2" sx={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>{m.text}</Typography>
              <Dim small>{m.by}, {when(m.at)}</Dim>
              <Typography variant="body2" color={m.state === 'failed' ? 'error' : 'textSecondary'}>{status(m)}</Typography>
            </Box>
          ))}
        </Box>
      )}
    </Section>
  );
}

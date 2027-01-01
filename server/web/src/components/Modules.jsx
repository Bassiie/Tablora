import { useEffect, useRef, useState } from 'react';
import { Box, Button, Card, CardActionArea, CardContent, Dialog, DialogActions, DialogContent, DialogTitle, TextField, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import AndroidIcon from '@mui/icons-material/Android';
import AppsIcon from '@mui/icons-material/Apps';
import Block from '@mui/icons-material/Block';
import Badge from '@mui/icons-material/BadgeOutlined';
import Chat from '@mui/icons-material/ChatOutlined';
import Certificate from '@mui/icons-material/VerifiedUserOutlined';
import Close from '@mui/icons-material/Close';
import Extension from '@mui/icons-material/Extension';
import Fact from '@mui/icons-material/FactCheck';
import LogIcon from '@mui/icons-material/PolicyOutlined';
import DataUsage from '@mui/icons-material/DataUsage';
import FileIcon from '@mui/icons-material/InsertDriveFileOutlined';
import Key from '@mui/icons-material/KeyOutlined';
import Lan from '@mui/icons-material/Lan';
import LightMode from '@mui/icons-material/LightModeOutlined';
import Lock from '@mui/icons-material/LockOutlined';
import Notifications from '@mui/icons-material/NotificationsOutlined';
import Palette from '@mui/icons-material/PaletteOutlined';
import Place from '@mui/icons-material/PlaceOutlined';
import PhoneLock from '@mui/icons-material/PhonelinkLock';
import PublicIcon from '@mui/icons-material/Public';
import Remote from '@mui/icons-material/ScreenshotMonitor';
import RuleIcon from '@mui/icons-material/Rule';
import Shield from '@mui/icons-material/ShieldOutlined';
import Sensors from '@mui/icons-material/Sensors';
import SimCard from '@mui/icons-material/SimCard';
import SystemUpdate from '@mui/icons-material/SystemUpdate';
import TabletIcon from '@mui/icons-material/TabletAndroid';
import Terminal from '@mui/icons-material/Terminal';
import Tune from '@mui/icons-material/Tune';
import WifiIcon from '@mui/icons-material/Wifi';
import { t } from '../i18n.js';
import { ask, sortBy } from '../store.js';
import { Collapsible } from './Collapsible.jsx';
import { Dim, IconAction, Page, Section } from './ui.jsx';

/** By the English name of a module, which is a group of the schema or a list such as the wifi networks. */
const ICONS = {
  Browser: PublicIcon, 'Browser rules': RuleIcon, Kiosk: Lock, 'Look of the menu': Palette, Apps: AppsIcon, 'App permissions and app settings': Key, Screen: LightMode,
  'Motion and proximity': Sensors, 'Remote management': Remote, Location: Place, 'Usage and mobile data': DataUsage, 'Logs of the tablet': LogIcon, Network: Lan, Tablet: TabletIcon, 'Android settings': Tune, 'Android updates': SystemUpdate,
  'Factory reset protection': Shield, 'Texts of Android': Chat, Compliance: Fact, Alerts: Notifications, Restrictions: Block, 'Files on the tablet': FileIcon, 'Wifi networks': WifiIcon, 'Mobile networks (APN)': SimCard, Certificates: Certificate, 'Client certificates': Badge, 'Screen lock': PhoneLock, Scripts: Terminal,
};
const iconOf = (id) => ICONS[id] || AndroidIcon;
const twoLines = { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' };

function Picker({ modules, onPick, onClose }) {
  const [search, setSearch] = useState('');
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (x) => words.some((w) => x.toLowerCase().includes(w));
  // What was searched for comes first, so that it shows why a module was found.
  const found = modules.filter((m) => words.every((w) => `${m.title} ${m.about.join(' ')}`.toLowerCase().includes(w)))
    .map((m) => ({ ...m, about: [...m.about].sort((a, b) => hit(b) - hit(a)) }));
  const enter = (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (found.length === 1) onPick(found[0].id);
  };
  return (
    <Dialog open onClose={onClose} fullWidth maxWidth="md" aria-labelledby="module-title">
      <DialogTitle id="module-title">{t('Add module')}</DialogTitle>
      <DialogContent>
        <Page sx={{ pt: 1 }}>
          <TextField autoFocus label={t('Search for a module or a setting')} value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={enter} />
          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(250px, 100%), 1fr))', gap: 1.5 }}>
            {found.map(({ id, title, about }) => {
              const Icon = iconOf(id);
              return (
                <Card key={id}>
                  <CardActionArea onClick={() => onPick(id)} sx={{ height: '100%' }}>
                    <CardContent sx={{ display: 'flex', gap: 1.5, height: '100%' }}>
                      <Icon color="primary" />
                      <Box sx={{ minWidth: 0 }}>
                        <Typography sx={{ fontWeight: 500 }}>{title}</Typography>
                        <Dim small sx={twoLines}>{about.join(', ')}</Dim>
                      </Box>
                    </CardContent>
                  </CardActionArea>
                </Card>
              );
            })}
          </Box>
          {!found.length && <Dim>{t('Nothing found.')}</Dim>}
        </Page>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}><Button variant="text" onClick={onClose}>{t('Cancel')}</Button></DialogActions>
    </Dialog>
  );
}

/**
 * The parts that a profile consists of. Every module has { id, title, about: texts to find it by, count: how much is filled in, clear, content, lazy }.
 * Without `clear` this user cannot take it out.
 * Modules with something in them are there from the start.
 */
export function Modules({ modules: all }) {
  const modules = sortBy(all, (m) => m.title);
  const [chosen, setChosen] = useState(() => modules.filter((m) => m.count > 0).map((m) => m.id));
  const [first] = useState(chosen);
  const [picking, setPicking] = useState(false);
  const [added, setAdded] = useState('');
  const box = useRef(null);
  useEffect(() => { if (added) box.current?.querySelector(`[data-module="${CSS.escape(added)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [added]);
  const shown = modules.filter((m) => chosen.includes(m.id));
  const rest = modules.filter((m) => !chosen.includes(m.id));
  const pick = (id) => {
    setPicking(false);
    setChosen((x) => [...x, id]);
    setAdded(id);
  };
  const remove = async (m) => {
    if (m.count > 0 && !(await ask(t('Remove the module {name} from this profile? What is filled in there is lost once you save.', { name: m.title }), { action: t('Remove'), danger: true }))) return;
    m.clear();
    setChosen((x) => x.filter((id) => id !== m.id));
    setAdded('');
  };
  const button = <Button startIcon={<Add />} disabled={!rest.length} onClick={() => setPicking(true)}>{t('Add module')}</Button>;
  return (
    <>
      {shown.length > 0 ? (
          <Section title={t('Modules')} action={button} padded={false}>
            <Box ref={box} sx={{ '& > * + *': { borderTop: 1, borderColor: 'divider' }, '& .MuiAccordion-root': { border: 0 } }}>
            {shown.map((m) => (
              <Box key={m.id} data-module={m.id}>
                <Collapsible title={m.title} icon={iconOf(m.id)} lazy={m.lazy} open={!first.includes(m.id) || first.length < 3} note={m.count ? t('{count} set', { count: m.count }) : t('Nothing filled in yet')}
                  action={m.clear && <IconAction icon={Close} label={t('Remove {name}', { name: m.title })} onClick={() => remove(m)} />}>
                  {m.content}
                </Collapsible>
              </Box>
            ))}
            </Box>
          </Section>
      ) : (
        <Section>
          <Box sx={{ textAlign: 'center', py: 3 }}>
            <Extension color="disabled" sx={{ fontSize: 48 }} />
            <Typography sx={{ mb: 2 }}>{t('This profile has no modules yet. Add the parts that it has to take care of, such as the browser or wifi networks.')}</Typography>
            {button}
          </Box>
        </Section>
      )}
      {picking && <Picker modules={rest} onPick={pick} onClose={() => setPicking(false)} />}
    </>
  );
}

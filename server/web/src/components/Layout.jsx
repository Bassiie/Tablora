import { useState } from 'react';
import { AppBar, Box, Button, Drawer, IconButton, List, ListItem, ListItemButton, ListItemIcon, ListItemText, Menu, MenuItem, Toolbar, Tooltip, Typography } from '@mui/material';
import AccountCircle from '@mui/icons-material/AccountCircle';
import Add from '@mui/icons-material/AddCircleOutlined';
import Assessment from '@mui/icons-material/Assessment';
import Bolt from '@mui/icons-material/BoltOutlined';
import Apps from '@mui/icons-material/SystemUpdate';
import Fact from '@mui/icons-material/FactCheck';
import Folder from '@mui/icons-material/FolderOutlined';
import History from '@mui/icons-material/History';
import Layers from '@mui/icons-material/Layers';
import Logout from '@mui/icons-material/Logout';
import MenuIcon from '@mui/icons-material/Menu';
import People from '@mui/icons-material/People';
import Place from '@mui/icons-material/PlaceOutlined';
import SettingsIcon from '@mui/icons-material/Settings';
import TabletIcon from '@mui/icons-material/TabletAndroid';
import Translate from '@mui/icons-material/Translate';
import { run } from '../api.js';
import { LANGUAGES, t } from '../i18n.js';
import { chooseLanguage, logout } from '../session.js';
import { may, useRoute, useStore } from '../store.js';

const WIDTH = 232;

export function LanguageMenu() {
  const { language } = useStore();
  const [anchor, setAnchor] = useState(null);
  return (
    <>
      <Button color="inherit" variant="text" startIcon={<Translate />} aria-label={`${t('Language')}: ${LANGUAGES[language]}`} aria-haspopup="menu" onClick={(e) => setAnchor(e.currentTarget)}>
        {language.toUpperCase()}
      </Button>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {Object.entries(LANGUAGES).map(([k, v]) => (
          <MenuItem key={k} lang={k} selected={k === language} onClick={() => { setAnchor(null); run(() => chooseLanguage(k)); }}>{v}</MenuItem>
        ))}
      </Menu>
    </>
  );
}

const Bar = ({ children, onMenu }) => (
  <AppBar position="fixed" sx={{ zIndex: (th) => th.zIndex.drawer + 1 }}>
    <Toolbar sx={{ gap: 1 }}>
      {onMenu && <IconButton color="inherit" edge="start" aria-label={t('Menu')} onClick={onMenu} sx={{ display: { md: 'none' } }}><MenuIcon /></IconButton>}
      <Typography variant="h6" component="strong" sx={{ flex: 1 }}>Tablora</Typography>
      <LanguageMenu />
      {children}
    </Toolbar>
  </AppBar>
);

const Main = ({ children, width = 1200 }) => (
  <Box component="main" sx={{ flex: 1, minWidth: 0, px: { xs: 2, md: 3 }, pb: 8 }}>
    <Toolbar />
    <Box sx={{ maxWidth: width, mx: 'auto', pt: 3 }}>{children}</Box>
  </Box>
);

/** Page without a menu, for logging in and the setup. */
export const PlainLayout = ({ children, width }) => <Box sx={{ display: 'flex' }}><Bar /><Main width={width}>{children}</Main></Box>;

function Navigation({ onClick }) {
  const { db } = useStore();
  const [page = ''] = useRoute();
  const { admin } = db.me;
  const items = [
    ['', t('Tablets'), TabletIcon, true],
    ['compliance', t('Compliance'), Fact, true],
    ['reports', t('Reports'), Assessment, true],
    ['apps', t('Updates & apps'), Apps, may(db, 'apps')],
    ['profiles', t('Profiles'), Layers, admin],
    ['groups', t('Groups'), Folder, admin],
    ['areas', t('Areas'), Place, admin],
    ['workflows', t('Workflows'), Bolt, admin],
    ['add', t('Add tablet'), Add, admin],
    ['users', t('Users'), People, admin],
    ['log', t('Log'), History, admin],
    ['settings', t('Settings'), SettingsIcon, admin],
    ['account', t('Account'), AccountCircle, true],
  ];
  return (
    <Box component="nav">
      <Toolbar />
      <List>
        {items.filter(([, , , show]) => show).map(([to, label, Icon]) => {
          const on = page === to || (page === 'device' && !to);
          return (
            <ListItem key={to} disablePadding>
              <ListItemButton component="a" href={`#/${to}`} selected={on} aria-current={on ? 'page' : undefined} onClick={onClick}>
                <ListItemIcon sx={{ minWidth: 40, color: on ? 'primary.main' : undefined }}><Icon /></ListItemIcon>
                <ListItemText primary={label} />
              </ListItemButton>
            </ListItem>
          );
        })}
      </List>
    </Box>
  );
}

/** `bare` leaves out the menu, for when only the own account is available. */
export function Layout({ children, bare }) {
  const { db } = useStore();
  const [open, setOpen] = useState(false);
  const paper = { sx: { width: WIDTH, boxSizing: 'border-box' } };
  return (
    <Box sx={{ display: 'flex' }}>
      <Bar onMenu={bare ? undefined : () => setOpen(true)}>
        <Typography variant="body2" sx={{ display: { xs: 'none', sm: 'block' } }}>{db.me.username}</Typography>
        <Tooltip title={t('Log out')}><IconButton color="inherit" aria-label={t('Log out')} onClick={() => run(logout)}><Logout /></IconButton></Tooltip>
      </Bar>
      {!bare && (
        <>
          <Drawer variant="temporary" open={open} onClose={() => setOpen(false)} slotProps={{ paper }} sx={{ display: { md: 'none' } }}><Navigation onClick={() => setOpen(false)} /></Drawer>
          <Drawer variant="permanent" slotProps={{ paper }} sx={{ width: WIDTH, flexShrink: 0, display: { xs: 'none', md: 'block' } }}><Navigation /></Drawer>
        </>
      )}
      <Main>{children}</Main>
    </Box>
  );
}

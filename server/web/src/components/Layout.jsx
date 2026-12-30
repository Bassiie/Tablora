import { useEffect, useState } from 'react';
import { AppBar, Box, Button, Collapse, Drawer, IconButton, List, ListItem, ListItemButton, ListItemIcon, ListItemText, Menu, MenuItem, Toolbar, Typography } from '@mui/material';
import AccountCircle from '@mui/icons-material/AccountCircle';
import Assessment from '@mui/icons-material/Assessment';
import Apps from '@mui/icons-material/SystemUpdate';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Info from '@mui/icons-material/InfoOutlined';
import Layers from '@mui/icons-material/Layers';
import Logout from '@mui/icons-material/Logout';
import MenuIcon from '@mui/icons-material/Menu';
import People from '@mui/icons-material/People';
import SettingsIcon from '@mui/icons-material/Settings';
import TabletIcon from '@mui/icons-material/TabletAndroid';
import Translate from '@mui/icons-material/Translate';
import { run } from '../api.js';
import { LANGUAGES, t } from '../i18n.js';
import { chooseLanguage, logout } from '../session.js';
import { may, useRoute, useStore } from '../store.js';
import { CompanyLogo, Logo } from './Logo.jsx';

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

const Bar = ({ children, onMenu, organization, company }) => (
  <AppBar position="fixed" sx={{ zIndex: (th) => th.zIndex.drawer + 1 }}>
    <Toolbar sx={{ gap: 1 }}>
      {onMenu && <IconButton color="inherit" edge="start" aria-label={t('Menu')} onClick={onMenu} sx={{ display: { md: 'none' } }}><MenuIcon /></IconButton>}
      <Logo />
      <Typography variant="h6" component="strong" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', visibility: { xs: company ? 'hidden' : 'visible', sm: 'visible' } }}>{['Tablora', organization?.name].filter(Boolean).join(' · ')}</Typography>
      {company && <CompanyLogo src={`/api/logo/${company}`} width={{ xs: 72, sm: 160 }} />}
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

/** The menu: groups of [address, name, whether this user may see it]. */
const menu = (db) => {
  const { admin } = db.me;
  return [
    ['tablets', t('Tablets'), TabletIcon, [['', t('All tablets'), true], ['groups', t('Groups'), admin], ['areas', t('Areas'), admin], ['add', t('Add tablet'), admin]]],
    ['configuration', t('Configuration'), Layers, [['profiles', t('Profiles'), admin], ['scripts', t('Scripts'), admin], ['workflows', t('Workflows'), admin]]],
    ['apps', t('Updates & apps'), Apps, [['apps', t('Apps'), may(db, 'apps')], ['rollouts', t('Staged rollouts'), admin], ['files', t('Files for profiles'), admin]]],
    ['monitoring', t('Monitoring'), Assessment, [['compliance', t('Compliance'), true], ['reports', t('Reports'), true], ['metrics', t('Measurements'), admin], ['log', t('Log'), admin]]],
    ['users', t('Users'), People, [['users', t('Users'), admin], ['roles', t('Roles'), admin], ['tokens', t('API tokens'), admin]]],
    ['settings', t('Settings'), SettingsIcon, [['settings', t('General'), admin], ['settings/server', t('Address and certificate'), admin && !db.organization], ['settings/home-assistant', t('Home Assistant'), admin], ['settings/login', t('Log in through a provider'), admin], ['settings/alerts', t('Alerts'), admin], ['settings/backup', t('Backup'), admin], ['organizations', t('Organizations'), db.organizations !== undefined]]],
    ['about', t('About Tablora'), Info, [['about', t('About Tablora'), true]]],
  ].map(([id, label, icon, items]) => ({ id, label, icon, items: items.filter(([, , show]) => show) })).filter((g) => g.items.length);
};

function NavLink({ to, label, icon: Icon, on, onClick }) {
  return (
    <ListItem disablePadding>
      <ListItemButton component="a" href={`#/${to}`} selected={on} aria-current={on ? 'page' : undefined} onClick={onClick} sx={Icon ? undefined : { pl: 7 }}>
        {Icon && <ListItemIcon sx={{ minWidth: 40, color: on ? 'primary.main' : undefined }}><Icon /></ListItemIcon>}
        <ListItemText primary={label} slotProps={Icon ? undefined : { primary: { variant: 'body2' } }} />
      </ListItemButton>
    </ListItem>
  );
}

/** One group is open at a time: the one of this page, until another one is clicked. */
function Navigation({ onClick }) {
  const { db } = useStore();
  const [page = '', part] = useRoute();
  const groups = menu(db);
  const all = groups.flatMap((g) => g.items.map(([to]) => to));
  const here = page === 'device' ? '' : [`${page}/${part}`, page].find((x) => all.includes(x));
  const current = groups.find((g) => g.items.some(([to]) => to === here))?.id;
  const [open, setOpen] = useState(current);
  useEffect(() => { if (current) setOpen(current); }, [current, here]);
  return (
    <Box component="nav">
      <Toolbar />
      <List>
        {groups.map(({ id, label, icon: Icon, items }) => {
          // A group with one page in it is that page.
          if (items.length === 1) return <NavLink key={id} to={items[0][0]} label={label} icon={Icon} on={here === items[0][0]} onClick={onClick} />;
          const on = open === id;
          return (
            <ListItem key={id} disablePadding sx={{ display: 'block' }}>
              <ListItemButton aria-expanded={on} onClick={() => setOpen(on ? null : id)}>
                <ListItemIcon sx={{ minWidth: 40, color: current === id ? 'primary.main' : undefined }}><Icon /></ListItemIcon>
                <ListItemText primary={label} />
                {on ? <ExpandLess color="action" /> : <ExpandMore color="action" />}
              </ListItemButton>
              <Collapse in={on} unmountOnExit>
                <List disablePadding dense aria-label={label}>{items.map(([to, name]) => <NavLink key={to} to={to} label={name} on={here === to} onClick={onClick} />)}</List>
              </Collapse>
            </ListItem>
          );
        })}
      </List>
    </Box>
  );
}

/** The user name in the bar, with the own account and logging out. */
function AccountMenu({ bare }) {
  const { db } = useStore();
  const [anchor, setAnchor] = useState(null);
  const close = () => setAnchor(null);
  return (
    <>
      <Button color="inherit" variant="text" startIcon={<AccountCircle />} aria-label={`${t('Account')}: ${db.me.username}`} aria-haspopup="menu" aria-expanded={!!anchor} onClick={(e) => setAnchor(e.currentTarget)}
        sx={{ '& .MuiButton-startIcon': { mr: { xs: 0, sm: 1 } } }}>
        <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' }, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{db.me.username}</Box>
      </Button>
      <Menu anchorEl={anchor} open={!!anchor} onClose={close}>
        {!bare && <MenuItem component="a" href="#/account" onClick={close}><ListItemIcon><AccountCircle fontSize="small" /></ListItemIcon>{t('Account')}</MenuItem>}
        <MenuItem onClick={() => { close(); run(logout); }}><ListItemIcon><Logout fontSize="small" /></ListItemIcon>{t('Log out')}</MenuItem>
      </Menu>
    </>
  );
}

/** `bare` leaves out the menu, for when only the own account is available. */
export function Layout({ children, bare }) {
  const [open, setOpen] = useState(false);
  const { db } = useStore();
  const [page] = useRoute();
  const paper = { sx: { width: WIDTH, boxSizing: 'border-box' } };
  return (
    <Box sx={{ display: 'flex' }}>
      <Bar organization={db?.organization} company={db?.logo} onMenu={bare ? undefined : () => setOpen(true)}>
        <AccountMenu bare={bare} />
      </Bar>
      {!bare && (
        <>
          <Drawer variant="temporary" open={open} onClose={() => setOpen(false)} slotProps={{ paper }} sx={{ display: { md: 'none' } }}><Navigation onClick={() => setOpen(false)} /></Drawer>
          <Drawer variant="permanent" slotProps={{ paper }} sx={{ width: WIDTH, flexShrink: 0, display: { xs: 'none', md: 'block' } }}><Navigation /></Drawer>
        </>
      )}
      <Main width={page ? undefined : 1800}>{children}</Main>
    </Box>
  );
}

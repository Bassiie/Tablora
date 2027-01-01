import { useEffect, useState } from 'react';
import { AppBar, Box, Button, Collapse, Drawer, IconButton, Link, List, ListItem, ListItemButton, ListItemIcon, ListItemText, Menu, MenuItem, Toolbar, Typography } from '@mui/material';
import AccountCircle from '@mui/icons-material/AccountCircle';
import Assessment from '@mui/icons-material/AssessmentOutlined';
import Apps from '@mui/icons-material/SystemUpdateAlt';
import Business from '@mui/icons-material/BusinessOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Info from '@mui/icons-material/InfoOutlined';
import Layers from '@mui/icons-material/LayersOutlined';
import Logout from '@mui/icons-material/Logout';
import MenuIcon from '@mui/icons-material/Menu';
import People from '@mui/icons-material/PeopleOutlined';
import SettingsIcon from '@mui/icons-material/SettingsOutlined';
import TabletIcon from '@mui/icons-material/TabletAndroidOutlined';
import Translate from '@mui/icons-material/Translate';
import { run } from '../api.js';
import { base, server } from '../base.js';
import { LANGUAGES, t } from '../i18n.js';
import { chooseLanguage, logout } from '../session.js';
import { may, maySet, placesOf, useRoute, useStore } from '../store.js';
import { CompanyLogo, Logo } from './Logo.jsx';

const WIDTH = 240;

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

const Brand = ({ name }) => (
  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, minWidth: 0 }}>
    <Logo size={30} />
    <Box sx={{ minWidth: 0 }}>
      <Typography component="strong" noWrap sx={{ display: 'block', fontSize: '1.125rem', lineHeight: 1.3, fontWeight: 700 }}>Tablora</Typography>
      {name && <Typography component="span" noWrap sx={{ display: 'block', fontSize: '0.8125rem', lineHeight: 1.3, opacity: 0.8 }}>{name}</Typography>}
    </Box>
  </Box>
);

/** The bar above the page. Without a menu next to it, it shows the logo. */
const Bar = ({ children, onMenu, organization, company, crumbs = [] }) => (
  <AppBar position="fixed" color="inherit" elevation={0} sx={{ bgcolor: 'background.paper', borderBottom: 1, borderColor: 'divider', ...(onMenu && { width: { md: `calc(100% - ${WIDTH}px)` }, ml: { md: `${WIDTH}px` } }) }}>
    <Toolbar sx={{ gap: 1 }}>
      {onMenu && <IconButton color="inherit" edge="start" aria-label={t('Menu')} onClick={onMenu} sx={{ display: { md: 'none' } }}><MenuIcon /></IconButton>}
      {!onMenu && <Brand name={organization?.name} />}
      <Box component="nav" aria-label={t('You are here')} sx={{ flex: 1, minWidth: 0 }}>
        <Box component="ol" sx={{ display: 'flex', alignItems: 'center', gap: 0.75, listStyle: 'none', m: 0, p: 0, fontSize: '0.875rem', color: 'text.secondary' }}>
          {crumbs.map(([name, to], i) => {
            const last = i === crumbs.length - 1;
            return (
              <Box component="li" key={i} sx={{ display: { xs: last ? 'flex' : 'none', sm: 'flex' }, alignItems: 'center', gap: 0.75, minWidth: 0, flexShrink: last ? 1 : 0 }}>
                {i > 0 && <ChevronRight sx={{ fontSize: 16, display: { xs: 'none', sm: 'block' } }} />}
                {last || to === undefined ? <Typography component="span" noWrap aria-current={last ? 'page' : undefined} sx={{ fontSize: 'inherit', ...(last && { fontWeight: 600, color: 'text.primary' }) }}>{name}</Typography>
                  : <Link href={`#/${to}`} color="inherit" noWrap>{name}</Link>}
              </Box>
            );
          })}
        </Box>
      </Box>
      {company && <CompanyLogo src={server(`logo/${company}`)} width={{ xs: 72, sm: 160 }} />}
      <LanguageMenu />
      {children}
    </Toolbar>
  </AppBar>
);

const Main = ({ children, width = 1320 }) => (
  <Box component="main" sx={{ flex: 1, minWidth: 0, px: { xs: 2, md: 3.5 }, pb: 8 }}>
    <Toolbar />
    <Box sx={{ maxWidth: width, mx: 'auto', pt: 3 }}>{children}</Box>
  </Box>
);

/** Page without a menu, for the setup. */
export const PlainLayout = ({ children, width }) => <Box sx={{ display: 'flex' }}><Bar /><Main width={width}>{children}</Main></Box>;

/** The menu: groups of [address, name, whether this user may see it]. */
const menu = (db) => {
  const { admin } = db.me;
  const manager = may(db, 'manage'), sets = maySet(db);
  const only = (items) => items.filter(([, , show]) => show);
  if (db.manageOnly) {
    return [
      ['organizations', t('Organizations'), Business, [['organizations', t('Organizations'), db.organizations !== undefined]]],
      ['users', t('Users'), People, [['users', t('Users'), admin], ['roles', t('Roles'), admin], ['access', t('Who has access'), admin]]],
      ['settings', t('Settings'), SettingsIcon, [['settings', t('General'), sets], ['settings/server', t('Address and certificate'), sets], ['settings/login', t('Log in through a provider'), sets], ['settings/alerts', t('Alerts'), sets], ['settings/backup', t('Backup'), sets]]],
      ['log', t('Log'), Assessment, [['log', t('Log'), admin]]],
      ['about', t('About Tablora'), Info, [['about', t('About Tablora'), true]]],
    ].map(([id, label, icon, items]) => ({ id, label, icon, items: only(items) })).filter((g) => g.items.length);
  }
  return [
    ['tablets', t('Tablets'), TabletIcon, [['', t('All tablets'), true], ['groups', t('Groups'), manager], ['areas', t('Areas'), admin], ['add', t('Add tablet'), manager]]],
    ['configuration', t('Configuration'), Layers, [['profiles', t('Profiles'), manager], ['scripts', t('Scripts'), admin], ['workflows', t('Workflows'), admin]]],
    ['apps', t('Updates & apps'), Apps, [['apps', t('Apps'), may(db, 'apps')], ['rollouts', t('Staged rollouts'), admin], ['updates', t('Android updates'), admin], ['files', t('Files for profiles'), admin]]],
    ['monitoring', t('Monitoring'), Assessment, [['compliance', t('Compliance'), true], ['reports', t('Reports'), true], ['metrics', t('Measurements'), admin], ['log', t('Log'), admin]]],
    ['users', t('Users'), People, [['users', t('Users'), may(db, 'users')], ['roles', t('Roles'), admin], ['access', t('Who has access'), admin], ['accounts', t('Service accounts'), admin], ['tokens', t('API tokens'), admin]]],
    ['settings', t('Settings'), SettingsIcon, [['settings', t('General'), sets], ['settings/server', t('Address and certificate'), sets && !db.organization], ['settings/home-assistant', t('Home Assistant'), sets], ['settings/login', t('Log in through a provider'), sets], ['settings/alerts', t('Alerts'), sets], ['settings/backup', t('Backup'), sets], ['organizations', t('Organizations'), db.organizations !== undefined]]],
    ['about', t('About Tablora'), Info, [['about', t('About Tablora'), true]]],
  ].map(([id, label, icon, items]) => ({ id, label, icon, items: only(items) })).filter((g) => g.items.length);
};

/** The menu is dark in both themes. */
const ITEM = { minHeight: 42, borderRadius: 1, color: 'sidebar.text', '&:hover': { bgcolor: 'sidebar.on' }, '&.Mui-selected, &.Mui-selected:hover': { bgcolor: 'sidebar.on', color: '#fff' }, '&.Mui-focusVisible': { outline: '2px solid #fff', outlineOffset: -2 } };
const NAME = { primary: { sx: { fontSize: '0.875rem', fontWeight: 'inherit' } } };
const NavIcon = ({ icon: Icon }) => <ListItemIcon sx={{ minWidth: 36, color: 'inherit' }}><Icon sx={{ fontSize: 20 }} /></ListItemIcon>;

function NavLink({ to, label, icon, on, onClick }) {
  return (
    <ListItem disablePadding sx={{ mb: 0.25 }}>
      <ListItemButton component="a" href={`#/${to}`} selected={on} aria-current={on ? 'page' : undefined} onClick={onClick} sx={{ ...ITEM, px: 1.5, fontWeight: on ? 600 : icon ? 500 : 400, ...(!icon && { minHeight: 38, pl: 6 }) }}>
        {icon && <NavIcon icon={icon} />}
        <ListItemText primary={label} slotProps={NAME} />
      </ListItemButton>
    </ListItem>
  );
}

/** The item of the menu that a page belongs to. */
const itemOf = (groups, [page = '', part]) => {
  const all = groups.flatMap((g) => g.items.map(([to]) => to));
  return page === 'device' ? '' : [`${page}/${part}`, page].find((x) => all.includes(x));
};

/** Where the page is in the menu, and the name of what is open: [name, address]. */
function crumbsOf(db, route) {
  const [page = '', part] = route;
  const groups = menu(db);
  const here = itemOf(groups, route);
  const group = groups.find((g) => g.items.some(([to]) => to === here));
  if (!group) return page === 'account' ? [[t('Account')]] : [];
  const name = group.items.find(([to]) => to === here)[1];
  const open = part && (page === 'device' ? db.devices : Array.isArray(db[page]) ? db[page] : []).find((x) => x.id === part);
  return [...(group.label === name ? [] : [[group.label]]), [name, here], ...(open?.name || open?.username ? [[open.name || open.username]] : [])];
}

/** One group is open at a time: the one of this page, until another one is clicked. */
function Navigation({ onClick }) {
  const { db } = useStore();
  const groups = menu(db);
  const here = itemOf(groups, useRoute());
  const current = groups.find((g) => g.items.some(([to]) => to === here))?.id;
  const [open, setOpen] = useState(current);
  useEffect(() => { if (current) setOpen(current); }, [current, here]);
  return (
    <Box component="nav" aria-label={t('Menu')} sx={{ px: 1.5, pb: 2 }}>
      <Toolbar disableGutters sx={{ px: 1.25, color: '#fff' }}><Brand name={db.organization?.name} /></Toolbar>
      <List>
        {groups.map(({ id, label, icon: Icon, items }) => {
          // A group with one page in it is that page.
          if (items.length === 1) return <NavLink key={id} to={items[0][0]} label={label} icon={Icon} on={here === items[0][0]} onClick={onClick} />;
          const on = open === id;
          return (
            <ListItem key={id} disablePadding sx={{ display: 'block', mb: 0.25 }}>
              <ListItemButton aria-expanded={on} onClick={() => setOpen(on ? null : id)} sx={{ ...ITEM, px: 1.5, fontWeight: current === id ? 600 : 500, ...(current === id && { color: '#fff' }) }}>
                <NavIcon icon={Icon} />
                <ListItemText primary={label} slotProps={NAME} />
                {on ? <ExpandLess sx={{ fontSize: 18 }} /> : <ExpandMore sx={{ fontSize: 18 }} />}
              </ListItemButton>
              <Collapse in={on} unmountOnExit>
                <List disablePadding aria-label={label} sx={{ pt: 0.25, pb: 1 }}>{items.map(([to, name]) => <NavLink key={to} to={to} label={name} on={here === to} onClick={onClick} />)}</List>
              </Collapse>
            </ListItem>
          );
        })}
      </List>
    </Box>
  );
}

/** To another organization where the same account may work. Each opens at its own address. */
function PlaceMenu() {
  const { db } = useStore();
  const [anchor, setAnchor] = useState(null);
  const places = placesOf(db);
  if (places.length < 2) return null;
  const here = places.find((p) => p.path.toLowerCase() === (db.organization?.path || base).toLowerCase())?.name || t('Choose an organization');
  return (
    <>
      <Button color="inherit" variant="text" startIcon={<Business />} aria-label={`${t('Organization')}: ${here}`} aria-haspopup="menu" aria-expanded={!!anchor} onClick={(e) => setAnchor(e.currentTarget)}
        sx={{ '& .MuiButton-startIcon': { mr: { xs: 0, sm: 1 } } }}>
        <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' }, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{here}</Box>
      </Button>
      <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
        {places.map((p) => <MenuItem key={p.path} component="a" href={`${p.path}/`} selected={p.name === here}>{p.name}</MenuItem>)}
      </Menu>
    </>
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
  const route = useRoute();
  const paper = { sx: { width: WIDTH, boxSizing: 'border-box', border: 0, bgcolor: 'sidebar.main' } };
  return (
    <Box sx={{ display: 'flex' }}>
      <Bar crumbs={bare ? [] : crumbsOf(db, route)} organization={db?.organization} company={db?.logo} onMenu={bare ? undefined : () => setOpen(true)}>
        {!bare && <PlaceMenu />}
        <AccountMenu bare={bare} />
      </Bar>
      {!bare && (
        <>
          <Drawer variant="temporary" open={open} onClose={() => setOpen(false)} slotProps={{ paper }} sx={{ display: { md: 'none' } }}><Navigation onClick={() => setOpen(false)} /></Drawer>
          <Drawer variant="permanent" slotProps={{ paper }} sx={{ width: WIDTH, flexShrink: 0, display: { xs: 'none', md: 'block' } }}><Navigation /></Drawer>
        </>
      )}
      <Main width={route[0] ? undefined : 1800}>{children}</Main>
    </Box>
  );
}

import { Suspense, lazy, useEffect, useRef } from 'react';
import { Box, CircularProgress } from '@mui/material';
import { reload } from './api.js';
import { Layout } from './components/Layout.jsx';
import { DialogHost, ToastHost, UploadHost } from './components/Hosts.jsx';
import { may, maySet, useRoute, useStore } from './store.js';
import { Login } from './pages/Login.jsx';

/** Every page is a file of its own, which the browser only fetches when it is opened. */
const page = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })));
const About = page(() => import('./pages/About.jsx'), 'About');
const Account = page(() => import('./pages/Account.jsx'), 'Account');
const AddTablet = page(() => import('./pages/AddTablet.jsx'), 'AddTablet');
const Areas = page(() => import('./pages/Areas.jsx'), 'Areas');
const AuditLog = page(() => import('./pages/AuditLog.jsx'), 'AuditLog');
const Compliance = page(() => import('./pages/Compliance.jsx'), 'Compliance');
const Device = page(() => import('./pages/device/Device.jsx'), 'Device');
const Groups = page(() => import('./pages/Groups.jsx'), 'Groups');
const Metrics = page(() => import('./pages/Metrics.jsx'), 'Metrics');
const Organizations = page(() => import('./pages/Organizations.jsx'), 'Organizations');
const Places = page(() => import('./pages/Places.jsx'), 'Places');
const Profiles = page(() => import('./pages/Profiles.jsx'), 'Profiles');
const ProfileFiles = page(() => import('./pages/Releases.jsx'), 'ProfileFiles');
const Releases = page(() => import('./pages/Releases.jsx'), 'Releases');
const Rollouts = page(() => import('./pages/Releases.jsx'), 'Rollouts');
const SystemUpdates = page(() => import('./pages/SystemUpdates.jsx'), 'SystemUpdates');
const Reports = page(() => import('./pages/Reports.jsx'), 'Reports');
const Scripts = page(() => import('./pages/Scripts.jsx'), 'Scripts');
const Settings = page(() => import('./pages/Settings.jsx'), 'Settings');
const SetupAccount = page(() => import('./pages/Setup.jsx'), 'SetupAccount');
const SetupSteps = page(() => import('./pages/Setup.jsx'), 'SetupSteps');
const Tablets = page(() => import('./pages/Tablets.jsx'), 'Tablets');
const Access = page(() => import('./pages/Access.jsx'), 'Access');
const Accounts = page(() => import('./pages/Accounts.jsx'), 'Accounts');
const Tokens = page(() => import('./pages/Tokens.jsx'), 'Tokens');
const MustTwoFactor = page(() => import('./pages/TwoFactor.jsx'), 'MustTwoFactor');
const Roles = page(() => import('./pages/Users.jsx'), 'Roles');
const Users = page(() => import('./pages/Users.jsx'), 'Users');
const Welcome = page(() => import('./pages/Welcome.jsx'), 'Welcome');
const Workflows = page(() => import('./pages/Workflows.jsx'), 'Workflows');

const PAGES = { about: About, device: Device, account: Account, compliance: Compliance, reports: Reports };
const MANAGER_PAGES = { add: AddTablet, profiles: Profiles, groups: Groups };
const ADMIN_PAGES = { areas: Areas, workflows: Workflows, scripts: Scripts, metrics: Metrics, rollouts: Rollouts, updates: SystemUpdates, files: ProfileFiles, roles: Roles, access: Access, accounts: Accounts, tokens: Tokens, log: AuditLog };

const Loading = ({ height = '60vh' }) => <Box sx={{ display: 'grid', placeItems: 'center', height }}><CircularProgress /></Box>;

function Page() {
  const { db } = useStore();
  const [name = '', part] = useRoute();
  useEffect(() => { window.scrollTo(0, 0); }, [name, name === 'device' || part]);
  // Changes come in by themselves, but not if a proxy blocks that connection.
  const last = useRef(name);
  useEffect(() => {
    if (last.current === name) return;
    last.current = name;
    reload().catch(() => {});
  }, [name]);
  // An address that only manages the server has no page with tablets.
  const first = !db.manageOnly || !db.me.admin ? null : db.organizations !== undefined ? 'organizations' : 'users';
  useEffect(() => { if (first && !name) window.location.replace(`#/${first}`); }, [first, name]);
  const elsewhere = !db.organization && (db.manageOnly || (db.places.length > 0 && db.places.every((p) => p.path)));
  const managed = { about: About, account: Account, ...(db.me.admin && { users: Users, roles: Roles, access: Access, log: AuditLog, [first]: first === 'users' ? Users : Organizations }), ...(maySet(db) && { settings: Settings }) };
  const Shown = db.manageOnly ? managed[name] || (first ? managed[first] : Places) : PAGES[name] || (name === 'organizations' && db.organizations !== undefined && Organizations) || (name === 'settings' && maySet(db) && Settings) || (name === 'apps' && may(db, 'apps') && Releases) || (may(db, 'manage') && MANAGER_PAGES[name]) || (name === 'users' && may(db, 'users') && Users) || (db.me.admin && ADMIN_PAGES[name]) || (elsewhere ? Places : Tablets);
  return <Suspense fallback={<Loading />}><Shown /></Suspense>;
}

function Screen() {
  const { phase, db } = useStore();
  const [name] = useRoute();
  if (phase === 'loading') return <Loading height="100vh" />;
  if (phase === 'setup' || phase === 'join') return <SetupAccount />;
  if (phase === 'welcome') return <Welcome />;
  if (phase === 'login' || !db) return <Login />;
  if (db.mustSetup2fa) return <Layout bare><MustTwoFactor /></Layout>;
  if (db.setup || (maySet(db) && name === 'setup')) return <SetupSteps />;
  return <Layout><Page /></Layout>;
}

export const App = () => (
  <>
    <Suspense fallback={<Loading height="100vh" />}><Screen /></Suspense>
    <UploadHost />
    <ToastHost />
    <DialogHost />
  </>
);

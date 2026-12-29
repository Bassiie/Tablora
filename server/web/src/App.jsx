import { useEffect } from 'react';
import { Box, CircularProgress } from '@mui/material';
import { Layout } from './components/Layout.jsx';
import { DialogHost, ToastHost, UploadHost } from './components/Hosts.jsx';
import { may, useRoute, useStore } from './store.js';
import { Account } from './pages/Account.jsx';
import { AddTablet } from './pages/AddTablet.jsx';
import { Areas } from './pages/Areas.jsx';
import { AuditLog } from './pages/AuditLog.jsx';
import { Compliance } from './pages/Compliance.jsx';
import { Device } from './pages/device/Device.jsx';
import { Groups } from './pages/Groups.jsx';
import { Login } from './pages/Login.jsx';
import { Metrics } from './pages/Metrics.jsx';
import { Profiles } from './pages/Profiles.jsx';
import { ProfileFiles, Releases, Rollouts } from './pages/Releases.jsx';
import { Reports } from './pages/Reports.jsx';
import { Scripts } from './pages/Scripts.jsx';
import { Settings } from './pages/Settings.jsx';
import { SetupAccount, SetupSteps } from './pages/Setup.jsx';
import { Tablets } from './pages/Tablets.jsx';
import { TwoFactor } from './pages/TwoFactor.jsx';
import { Roles, Users } from './pages/Users.jsx';
import { Workflows } from './pages/Workflows.jsx';

const PAGES = { device: Device, account: Account, compliance: Compliance, reports: Reports };
const ADMIN_PAGES = { add: AddTablet, profiles: Profiles, groups: Groups, areas: Areas, workflows: Workflows, scripts: Scripts, metrics: Metrics, rollouts: Rollouts, files: ProfileFiles, users: Users, roles: Roles, log: AuditLog, settings: Settings };

function Page() {
  const { db } = useStore();
  const [page = '', part] = useRoute();
  useEffect(() => { window.scrollTo(0, 0); }, [page, page === 'device' || part]);
  const Shown = PAGES[page] || (page === 'apps' && may(db, 'apps') && Releases) || (db.me.admin && ADMIN_PAGES[page]) || Tablets;
  return <Shown />;
}

function Screen() {
  const { phase, db } = useStore();
  const [page] = useRoute();
  if (phase === 'loading') return <Box sx={{ display: 'grid', placeItems: 'center', height: '100vh' }}><CircularProgress /></Box>;
  if (phase === 'setup') return <SetupAccount />;
  if (phase === 'login' || !db) return <Login />;
  if (db.mustSetup2fa) return <Layout bare><TwoFactor must /></Layout>;
  if (db.setup || (db.me.admin && page === 'setup')) return <SetupSteps />;
  return <Layout><Page /></Layout>;
}

export const App = () => (
  <>
    <Screen />
    <UploadHost />
    <ToastHost />
    <DialogHost />
  </>
);

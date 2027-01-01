import { useEffect, useState } from 'react';
import { Link, Typography } from '@mui/material';
import { api, run } from '../api.js';
import { Logo } from '../components/Logo.jsx';
import { Dim, Facts, Page, PageTitle, Section } from '../components/ui.jsx';
import { onDate, size, t, when } from '../i18n.js';

const SOURCE = 'https://github.com/Bassiie/Tablora';

const standby = (s) => (!s.near ? t('Cannot be reached, last contact: {time}', { time: when(s.contact) }) : s.synced ? t('Up to date') : t('Still copying'));

export function About() {
  const [about, setAbout] = useState(null);
  useEffect(() => { run(async () => setAbout(await api('GET', 'about'))); }, []);
  // The pages of this version, which can differ from the newest one.
  const tag = about && `v${about.version}`;
  const links = about ? [
    [t('Release notes'), `${SOURCE}/releases/tag/${tag}`],
    [t('Guide'), `${SOURCE}/blob/${tag}/docs/guide.md`],
    [t('Source code'), SOURCE],
    [t('Report a problem'), `${SOURCE}/issues`],
  ] : [];
  return (
    <Page sx={{ maxWidth: 720 }}>
      <PageTitle>{t('About Tablora')}</PageTitle>
      <Section>
        <Logo size={72} label="Tablora" />
        <Typography>{t('Management for Android tablets on your own server, without a cloud.')}</Typography>
        {about && <Facts rows={[
          [t('Version'), about.version],
          ...(about.node ? [
            [t('Newest app on this server'), about.app || t('None')],
            [t('Server running since'), when(about.startedAt)],
            ['Node.js', about.node],
            ...(about.standby ? [[t('Standby server'), standby(about.standby)]] : []),
          ] : []),
          ...(about.limits ? [
            [t('Storage'), about.limits.quota === null ? size(about.limits.used) : t('{used} of {max} GB', { used: size(about.limits.used), max: about.limits.quota })],
            ...(about.limits.maxTablets ? [[t('Tablets'), t('{count} of at most {max}', { count: about.limits.tablets, max: about.limits.maxTablets })]] : []),
            ...(about.limits.until ? [[t('Last day'), onDate(about.limits.until)]] : []),
          ] : []),
        ]} />}
      </Section>
      <Section title={t('More information')}>
        {links.map(([label, href]) => <Link key={href} href={href} target="_blank" rel="noopener noreferrer">{label}</Link>)}
        <Dim small>{t('These links open GitHub.')}</Dim>
      </Section>
      <Section title={t('License')}>
        <Typography>{t('Tablora is free software under the GNU Affero General Public License, version 3. You may use, share and change it under the terms of that license. It comes without any warranty.')}</Typography>
        <Link href={`${SOURCE}/blob/${tag || 'main'}/LICENSE`} target="_blank" rel="noopener noreferrer">{t('Read the license')}</Link>
      </Section>
    </Page>
  );
}

import { useEffect, useRef, useState } from 'react';
import { Chip } from '@mui/material';
import { act, run } from '../../api.js';
import { DataTable, Dim, Row, RunButton, Section } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { useDb } from '../../store.js';

export function Apps({ d }) {
  const db = useDb();
  const [apps, setApps] = useState(null);
  const timer = useRef(null);
  const load = () => run(async () => {
    const { data } = await act(d.id, 'apps.list');
    setApps(data.sort((a, b) => a.label.localeCompare(b.label)));
  });
  useEffect(() => {
    load();
    return () => clearTimeout(timer.current);
  }, []);
  const uninstall = async (pkg) => {
    const r = await act(d.id, 'apps.uninstall', { package: pkg });
    if (!r.queued) timer.current = setTimeout(load, 2000);
    return r;
  };
  return (
    <Section>
      {apps ? (
        <DataTable head={[t('App'), t('Package'), t('Version'), '']} rows={apps.map((a) => ({
          key: a.package,
          cells: [<Row>{a.label}{a.hidden && <Chip size="small" variant="outlined" label={t('Hidden')} />}</Row>, a.package, a.version,
            <Row sx={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
              <RunButton size="small" ok={t('App opened')} onRun={() => act(d.id, 'apps.open', { package: a.package })}>{t('Open')}</RunButton>
              {!a.system && a.package !== db.agentPackage && <RunButton size="small" danger confirm={t('Uninstall {name} from the tablet?', { name: a.package })} ok={t('Uninstalling')} onRun={() => uninstall(a.package)}>{t('Delete')}</RunButton>}
            </Row>],
        }))} />
      ) : <Dim>{t('Loading')}</Dim>}
    </Section>
  );
}

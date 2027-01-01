import { useRef } from 'react';
import { Box, Link, List, ListItem, ListItemText, Typography } from '@mui/material';
import ArrowDownward from '@mui/icons-material/ArrowDownward';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import Close from '@mui/icons-material/Close';
import { t } from '../i18n.js';
import { byName, groupNames, may, useDb } from '../store.js';
import { Dim, Field, IconAction, LABEL } from './ui.jsx';

/** Ordered list of profiles, highest priority first. `d` is the tablet, if there is one: it can get more profiles through its groups. */
export function ProfilePicker({ ids, onChange, d }) {
  const db = useDb();
  const box = useRef(null);
  const rest = byName(db.profiles.filter((p) => !ids.includes(p.id)));
  const through = (d?.activeProfileIds || []).filter((id) => !d.profileIds.includes(id)).flatMap((id) => db.profiles.find((p) => p.id === id) || []);
  const via = (p) => (p.groups ? t('Through the group {names}', { names: groupNames(db, p.groups.filter((g) => d.groups.includes(g))) }) : t('Through a group'));
  const move = (id, step) => {
    const next = ids.filter((x) => x !== id);
    next.splice(ids.indexOf(id) + step, 0, id);
    onChange(next);
    // The button at the end of the list is disabled now; keep the keyboard focus on the same profile.
    setTimeout(() => {
      if (box.current && !box.current.contains(document.activeElement)) box.current.querySelector(`[data-id="${CSS.escape(id)}"] button:enabled`)?.focus();
    });
  };
  return (
    <Box ref={box}>
      <Typography variant="body2" sx={LABEL}>{t('Profiles')}</Typography>
      {!ids.length && !through.length && <Dim small>{t('No profile: the standard settings apply.')}</Dim>}
      <List dense disablePadding sx={{ mb: 1 }}>
        {ids.map((id, i) => {
          const name = db.profiles.find((p) => p.id === id)?.name || '';
          return (
            <ListItem key={id} data-id={id} divider disableGutters>
              <ListItemText primary={may(db, 'manage') ? <Link href={`#/profiles/${id}`}>{name}</Link> : name} />
              <IconAction icon={ArrowUpward} label={t('Move {name} up', { name })} disabled={!i} onClick={() => move(id, -1)} />
              <IconAction icon={ArrowDownward} label={t('Move {name} down', { name })} disabled={i === ids.length - 1} onClick={() => move(id, 1)} />
              <IconAction icon={Close} label={t('Remove {name}', { name })} disabled={ids.length === 1 && db.profiles.some((p) => p.id === 'default')} onClick={() => onChange(ids.filter((x) => x !== id))} />
            </ListItem>
          );
        })}
        {through.map((p) => (
          <ListItem key={p.id} divider disableGutters>
            <ListItemText primary={may(db, 'manage') ? <Link href={`#/profiles/${p.id}`}>{p.name}</Link> : p.name} secondary={via(p)} />
          </ListItem>
        ))}
      </List>
      {rest.length > 0 && <Field label={t('Add profile')} hideLabel value="" onChange={(e) => e.target.value && onChange([e.target.value, ...ids])} options={[['', `${t('Add profile')}…`], ...rest.map((p) => [p.id, p.name])]} />}
      <Dim small sx={{ mt: 1 }}>{t('Profiles are combined. If two set the same thing, the highest one wins; lists of apps, files, wifi networks and certificates are added together.')} {through.length > 0 && t('Profiles of a group come after those of the tablet itself, but before the default profile.')}</Dim>
    </Box>
  );
}

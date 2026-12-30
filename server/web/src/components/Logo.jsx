import { Box } from '@mui/material';
import logo from '../logo.svg';
import { t } from '../i18n.js';

/** The logo of Tablora. Without a `label` it is decoration next to its name. */
export const Logo = ({ size = 32, label = '', sx }) => <Box component="img" src={logo} alt={label} sx={{ display: 'block', flexShrink: 0, width: size, height: size, ...sx }} />;

/** The logo of the company, on white, because most logos are made for that. */
export const CompanyLogo = ({ src, height = 32, width = 160, sx }) => (
  <Box sx={{ display: 'flex', flexShrink: 0, p: 0.5, borderRadius: 1, bgcolor: '#fff', ...sx }}>
    <Box component="img" src={src} alt={t('Company logo')} sx={{ display: 'block', maxHeight: height, maxWidth: width, objectFit: 'contain' }} />
  </Box>
);

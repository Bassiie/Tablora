import { createTheme } from '@mui/material/styles';

const RADIUS = 6;
/** Height of the bar at the top, which stays in view. */
export const BAR = 64;

/** Besides the usual colors: `sidebar` for the menu, `soft` behind what is selected, and `tint` behind the labels, with the text on it. */
const light = {
  primary: { main: '#0b6b57' }, error: { main: '#ab2720' },
  background: { default: '#f6f8f7', paper: '#ffffff' }, text: { primary: '#15211d', secondary: '#56635f' }, divider: '#e1e6e4',
  sidebar: { main: '#10241f', text: '#bccbc6', on: '#20413a' }, soft: { main: '#e6f2ee' }, track: { main: '#dfe6e3' },
  tint: { ok: '#e4f4ea', okText: '#17693a', bad: '#fdeceb', badText: '#ab2720', warn: '#fdf2dc', warnText: '#7d5108', off: '#eceff0', offText: '#4c5659' },
  TableCell: { border: '#e1e6e4' }, DataGrid: { bg: '#ffffff', headerBg: '#f6f8f7' },
};
const dark = {
  primary: { main: '#5cc9ad' }, error: { main: '#ff8a80' },
  background: { default: '#0f1514', paper: '#171f1d' }, text: { primary: '#e8efec', secondary: '#9dada7' }, divider: '#2a3532',
  sidebar: { main: '#0a100e', text: '#bccbc6', on: '#1c332d' }, soft: { main: '#1c332d' }, track: { main: '#2f3b38' },
  tint: { ok: '#17352a', okText: '#7fdca8', bad: '#3d1f1d', badText: '#ffaaa2', warn: '#392c14', warnText: '#f0c674', off: '#29312f', offText: '#b9c5c1' },
  TableCell: { border: '#2a3532' }, DataGrid: { bg: '#171f1d', headerBg: '#0f1514' },
};

/** Light or dark follows the preference of the system. */
export const theme = createTheme({
  cssVariables: true,
  colorSchemes: { light: { palette: light }, dark: { palette: dark } },
  shape: { borderRadius: RADIUS },
  mixins: { toolbar: { minHeight: BAR } },
  typography: {
    fontFamily: 'Inter, system-ui, sans-serif',
    h5: { fontSize: '1.5rem', lineHeight: 1.35, fontWeight: 700, letterSpacing: '-0.01em' },
    h6: { fontSize: '0.9375rem', lineHeight: 1.5, fontWeight: 600, letterSpacing: 0 },
    body1: { fontSize: '0.9375rem', letterSpacing: 0 },
    body2: { letterSpacing: 0 },
    caption: { fontSize: '0.8125rem', letterSpacing: 0 },
    button: { textTransform: 'none', fontWeight: 600, letterSpacing: 0 },
  },
  components: {
    // A field that the browser points at must not end up under the bar and the title.
    MuiCssBaseline: { styleOverrides: { html: { scrollPaddingTop: 160 } } },
    MuiButton: {
      defaultProps: { variant: 'outlined', disableElevation: true },
      styleOverrides: { root: { minHeight: 38 }, sizeSmall: { minHeight: 0 } },
      variants: [{ props: { variant: 'outlined', color: 'primary' }, style: ({ theme: th }) => ({ color: th.vars.palette.text.primary, borderColor: `rgba(${th.vars.palette.text.primaryChannel} / 0.28)`, backgroundColor: th.vars.palette.background.paper }) }],
    },
    MuiButtonBase: { styleOverrides: { root: { flexShrink: 0 } } },
    MuiCard: { defaultProps: { variant: 'outlined' }, styleOverrides: { root: { borderRadius: 10 } } },
    MuiPaper: { styleOverrides: { root: { backgroundImage: 'none' } } },
    MuiDialog: { styleOverrides: { paper: { borderRadius: 10 } } },
    MuiTextField: { defaultProps: { size: 'small', fullWidth: true } },
    MuiInputBase: { styleOverrides: { root: { fontSize: '0.875rem' } } },
    MuiOutlinedInput: { styleOverrides: { root: ({ theme: th }) => ({ backgroundColor: th.vars.palette.background.paper }) } },
    MuiFormHelperText: { styleOverrides: { root: { fontSize: '0.8125rem', lineHeight: 1.45 } } },
    MuiFormControlLabel: { styleOverrides: { label: { fontSize: '0.875rem' } } },
    MuiMenuItem: { styleOverrides: { root: { fontSize: '0.875rem' } } },
    MuiTable: { defaultProps: { size: 'small' } },
    MuiTableCell: { styleOverrides: { root: { padding: '10px 14px' }, head: ({ theme: th }) => ({ backgroundColor: th.vars.palette.background.default, color: th.vars.palette.text.secondary, fontSize: '0.8125rem', fontWeight: 600 }) } },
    MuiTableBody: { styleOverrides: { root: { '& tr:last-child > td': { borderBottom: 0 } } } },
    MuiTab: { styleOverrides: { root: { minWidth: 0, padding: '10px 14px', fontSize: '0.875rem' } } },
    MuiLink: { defaultProps: { underline: 'hover' }, styleOverrides: { root: { fontWeight: 500 } } },
    MuiAccordion: { defaultProps: { variant: 'outlined', disableGutters: true } },
  },
});

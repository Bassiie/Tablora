import { createTheme } from '@mui/material/styles';

/** Light or dark follows the preference of the system. */
export const theme = createTheme({
  cssVariables: true,
  colorSchemes: {
    light: { palette: { primary: { main: '#0b6b57' }, background: { default: '#f3f5f4', paper: '#ffffff' } } },
    dark: { palette: { primary: { main: '#4fc3a6' }, background: { default: '#121615', paper: '#1b211f' } } },
  },
  shape: { borderRadius: 8 },
  typography: { button: { textTransform: 'none' } },
  components: {
    MuiButton: { defaultProps: { variant: 'outlined' } },
    MuiButtonBase: { styleOverrides: { root: { flexShrink: 0 } } },
    MuiCard: { defaultProps: { variant: 'outlined' } },
    MuiTextField: { defaultProps: { size: 'small', fullWidth: true } },
    MuiTable: { defaultProps: { size: 'small' } },
    MuiLink: { defaultProps: { underline: 'hover' } },
    MuiAccordion: { defaultProps: { variant: 'outlined', disableGutters: true } },
  },
});

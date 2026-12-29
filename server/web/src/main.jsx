import { createRoot } from 'react-dom/client';
import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import '@fontsource/roboto/latin-400.css';
import '@fontsource/roboto/latin-500.css';
import '@fontsource/roboto/latin-700.css';
import '@fontsource/roboto/latin-ext-400.css';
import '@fontsource/roboto/latin-ext-500.css';
import '@fontsource/roboto/latin-ext-700.css';
import { App } from './App.jsx';
import { boot } from './session.js';
import { theme } from './theme.js';

/** The server only allows styles that carry the nonce of this page. */
const nonce = document.querySelector('meta[property=csp-nonce]')?.nonce;
const cache = createCache({ key: 'mui', prepend: true, nonce });

createRoot(document.querySelector('#app')).render(
  <CacheProvider value={cache}>
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <App />
    </ThemeProvider>
  </CacheProvider>,
);
boot();

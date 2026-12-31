import { createRoot } from 'react-dom/client';
import createCache from '@emotion/cache';
import { CacheProvider } from '@emotion/react';
import { ThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/inter/latin-ext-400.css';
import '@fontsource/inter/latin-ext-500.css';
import '@fontsource/inter/latin-ext-600.css';
import '@fontsource/inter/latin-ext-700.css';
import { App } from './App.jsx';
import { nonce } from './nonce.js';
import { boot } from './session.js';
import { theme } from './theme.js';

// After an update of the server the files of the old version are gone. Once, because a missing file must not keep loading the page again.
window.addEventListener('vite:preloadError', (e) => {
  if (Date.now() - Number(sessionStorage.getItem('reloaded')) < 60_000) return;
  e.preventDefault();
  sessionStorage.setItem('reloaded', Date.now());
  window.location.reload();
});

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

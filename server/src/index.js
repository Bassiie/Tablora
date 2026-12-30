import { createApp } from './app.js';

/** Everything else is set on the setup page and under Settings. */
const { DATA_DIR = './data', BACKUP_DIR, PORT = '8080', HTTPS_PORT = '8443', PUBLIC_HTTPS_PORT = HTTPS_PORT, ALLOW_HTTP, SECRET_KEY_FILE } = process.env;

const { server, httpsServer, organizations, close, auth } = await createApp({
  dataDir: DATA_DIR, backupDir: BACKUP_DIR, tls: true, httpsPort: PUBLIC_HTTPS_PORT, allowHttp: ALLOW_HTTP === 'true', keyFile: SECRET_KEY_FILE,
});
server.listen(Number(PORT), () => console.log(`Tablora listens on port ${PORT} (http, for tablets)`));
httpsServer.listen(Number(HTTPS_PORT), () => console.log(`Admin page on port ${HTTPS_PORT} (https)`));
if (auth.needsSetup) console.log(`\n  New server: open https://<address of this server>:${PUBLIC_HTTPS_PORT} to set it up,\n  or open the address of your https reverse proxy.\n  Setup code: ${auth.setupCode}\n`);

// Without this one organization could stop the server for all others.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (e) => {
    if (organizations.blame(e)) return;
    console.error(e);
    process.exit(1);
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    close();
    process.exit(0);
  });
}

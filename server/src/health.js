/** For Docker: ends with an error if the server does not answer. */
const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8080}/health`, { signal: AbortSignal.timeout(4000) }).catch(() => null);
process.exit(r?.ok ? 0 : 1);

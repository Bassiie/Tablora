/** Where this page is: '' for the server itself, or /o/<short name> for an organization on it. */
export const base = /^\/o\/[^/]+/i.exec(window.location.pathname)?.[0] || '';
/** The short name in the address. It can be anything, also of an organization that is not there. */
export const named = /^[a-z0-9-]{1,40}$/i.exec(base.slice(3))?.[0] || '';
/** An address of the API, for what does not go through api(). */
export const server = (path) => `${base}/api/${path}`;

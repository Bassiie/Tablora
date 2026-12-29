/** The server only allows styles that carry the nonce of this page. */
export const nonce = document.querySelector('meta[property=csp-nonce]')?.nonce;

/**
 * Browser-only replacement for cross-fetch used by copc.js.
 * @param input - URL or Request accepted by the Fetch API.
 * @param init - Optional Fetch API request options.
 * @returns Native browser fetch promise.
 */
const browserFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export default browserFetch;

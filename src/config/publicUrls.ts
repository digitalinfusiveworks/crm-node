/**
 * Public addresses of the API and the CRM app.
 *
 * Settings from the environment win. On the live server a missing (or localhost)
 * setting falls back to the Cubigent domain, never to localhost.
 */
const PROD_API = 'https://api.cubigent.com';
const PROD_APP = 'https://apps.cubigent.com';

const isLocal = (url: string) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(url);

function pick(candidates: (string | undefined)[], prodDefault: string, devDefault: string): string {
  const production = process.env.NODE_ENV === 'production';
  const set = candidates.map((v) => v?.trim()).find((v) => v && !(production && isLocal(v)));
  return (set || (production ? prodDefault : devDefault)).replace(/\/+$/, '');
}

/** Where providers (Facebook, Google…) and message links reach this API. */
export const publicApiUrl = (...preferred: (string | undefined)[]): string =>
  pick([...preferred, process.env.API_BASE_URL, process.env.API_PUBLIC_URL, process.env.PUBLIC_API_URL], PROD_API, `http://localhost:${process.env.PORT || 8000}`);

/** Where the browser is sent back to after connecting an account. */
export const publicAppUrl = (): string =>
  pick([process.env.APP_BASE_URL, process.env.CLIENT_URL, process.env.APP_URL], PROD_APP, 'http://localhost:5173');

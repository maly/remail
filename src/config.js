import path from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const host = process.env.HOST || '127.0.0.1';
if (!LOOPBACK.has(host)) {
  throw new Error(`HOST must be a loopback address (127.0.0.1, localhost, ::1), got "${host}"`);
}
const port = Number(process.env.PORT || 3000);

export const config = {
  host,
  port,
  redirectUri: process.env.GOOGLE_REDIRECT_URI || `http://localhost:${port}/auth/google/callback`,
  clientId: process.env.GOOGLE_CLIENT_ID || '',
  clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  dataDir: path.resolve(process.env.DATA_DIR || 'data'),
  cacheDir: path.resolve(process.env.CACHE_DIR || '.cache'),
  cacheDays: Number(process.env.CACHE_DAYS || 90),
  cacheLimit: Number(process.env.CACHE_LIMIT || 5000),
  // Jev (TypeSafe) API key: server side only, never sent to the browser.
  typesafeApiKey: process.env.TYPESAFE_API_KEY || '',
};

export const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';

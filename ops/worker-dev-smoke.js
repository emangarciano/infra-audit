import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const origin = 'https://infra-audit-dev.garciano-eman.workers.dev';
const paths = ['/', '/app.js', '/api/session'];
const options = () => ({ redirect: 'manual', signal: AbortSignal.timeout(25000) });
for (const path of paths) {
  const response = await fetch(origin + path, options());
  console.log('Dev anonymous', path, response.status);
  assert.ok(response.status === 302 &&
    response.headers.get('location')?.startsWith('https://small-snowflake-080c.cloudflareaccess.com/'),
  'Expected a redirect to Cloudflare Access for ' + path);
}
if (!process.argv.includes('--preflight')) {
  const headers = {
    'CF-Access-Client-Id': process.env.PACCO_DEV_SMOKE_ID,
    'CF-Access-Client-Secret': process.env.PACCO_DEV_SMOKE_SECRET,
  };
  assert.ok(Object.values(headers).every(Boolean), 'Dev Access credentials required for authenticated checks.');
  for (const path of paths) {
    const response = await fetch(origin + path, { ...options(), headers });
    console.log('Dev authenticated', path, response.status);
    if (path === '/api/session') {
      // The session handler opens a PostgreSQL transaction before checking the app session.
      assert.equal(response.status, 401);
      assert.match((await response.json()).error, /sign in to continue/i);
    } else {
      assert.equal(response.status, 200);
      const file = path === '/' ? '/index.html' : path;
      assert.ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync('public' + file)),
        'Deployed content differs from public' + file);
    }
  }
}

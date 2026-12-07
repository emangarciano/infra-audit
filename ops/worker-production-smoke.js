import assert from 'node:assert/strict';

const origin = 'https://infra-audit.garciano-eman.workers.dev';
const headers = {
  'CF-Access-Client-Id': process.env.PACCO_ACCESS_SMOKE_ID ?? '',
  'CF-Access-Client-Secret': process.env.PACCO_ACCESS_SMOKE_SECRET ?? '',
};

for (const path of ['/', '/app.js', '/api/session']) {
  const r = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  console.log('Production anonymous', path, r.status);
  assert.notEqual(r.status, 200);
  const identityRedirect = r.headers.get('location')?.startsWith('https://small-snowflake-080c.cloudflareaccess.com/');
  assert.ok((r.status === 302 && identityRedirect) || r.status === 403, 'Cloudflare Access did not protect ' + path);
}

if (!process.argv.includes('--preflight') && headers['CF-Access-Client-Id'] && headers['CF-Access-Client-Secret']) {
  for (const [path, status] of [['/', 200], ['/app.js', 200], ['/api/session', 401]]) {
    const r = await fetch(origin + path, { headers, redirect: 'manual', signal: AbortSignal.timeout(25000) });
    console.log('Production authorized', path, r.status, r.headers.get('x-pacco-access-check'), Boolean(r.headers.get('set-cookie')));
    assert.equal(r.status, status);
    if (path === '/api/session') assert.match((await r.json()).error, /sign in/i);
  }
}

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
  const cases = [['/api/session', 401], ['/', 200], ['/app.js', 200]];
  const results = [];
  for (const [path, status] of cases) {
    const options = { headers, redirect: 'manual', signal: AbortSignal.timeout(25000) };
    let r = await fetch(origin + path, options);
    const tokenCookie = r.headers.getSetCookie().map((cookie) => cookie.split(';')[0])
      .find((cookie) => cookie.startsWith('CF_Authorization=') && cookie.length > 'CF_Authorization='.length);
    if (r.status !== status && tokenCookie) {
      r = await fetch(origin + path, { ...options, headers: { ...headers, cookie: tokenCookie } });
    }
    const gate = r.headers.get('x-pacco-access-check');
    if (gate === 'audience' && tokenCookie) {
      try {
        const parts = tokenCookie.slice('CF_Authorization='.length).split('.');
        const claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
        const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
        console.log('Access diagnostic audience IDs', JSON.stringify(audience.filter((x) => typeof x === 'string' && /^[a-f0-9]{32,64}$/.test(x))));
      } catch { console.log('Access diagnostic cookie unavailable'); }
    }
    const info = { path, status: r.status, expected: status, gate,
      cookieIssued: Boolean(tokenCookie), contentType: r.headers.get('content-type') };
    console.log('Production authenticated check', JSON.stringify(info));
    let reachedApp = true;
    if (path === '/api/session') {
      try { reachedApp = /sign in/i.test((await r.json()).error); } catch { reachedApp = false; }
    }
    results.push(r.status === status && reachedApp);
  }
  assert.ok(results.every(Boolean), 'One or more authorized requests did not reach the app.');
}

import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';

const origin = 'https://infra-audit-preview.garciano-eman.workers.dev';
const secret = process.env.PACCO_PREVIEW_SMOKE_KEY;
assert.ok(secret, 'Set PACCO_PREVIEW_SMOKE_KEY for the fixture preview.');

async function check(path, status, authorized, body) {
  const headers = authorized ? { authorization: 'Bearer ' + secret } : {};
  if (body) {
    headers.origin = origin;
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(origin + path, {
    headers,
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  console.log('Preview smoke', path, authorized ? 'authorized' : 'anonymous', response.status);
  assert.equal(response.status, status, 'Unexpected response for ' + path + ': ' +
    (await response.clone().text()).slice(0, 100));
  return response;
}

for (const path of ['/', '/app.js', '/api/session']) await check(path, 401, false);
await check('/', 200, true);
await check('/app.js', 200, true);
await check('/api/session', 401, true);
const login = await check('/api/session', 401, true, { username: 'cf-preview-nonexistent', pin: '1234' });
assert.match((await login.json()).error, /incorrect/i);

const fixtureSalt = 'a4d37e97b2a54a5b100625e737368521';
console.log('Synthetic preview verifier:', fixtureSalt + ':' +
  scryptSync('1379', fixtureSalt, 64).toString('hex'));

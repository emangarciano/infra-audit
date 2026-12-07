import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

const origin = 'https://infra-audit-preview.garciano-eman.workers.dev';
const secret = process.env.PACCO_PREVIEW_SMOKE_KEY;
assert.ok(secret, 'Set PACCO_PREVIEW_SMOKE_KEY for the fixture preview.');

async function check(path, status, { authorized = true, method = 'GET', cookie, body } = {}) {
  const headers = authorized ? { authorization: 'Bearer ' + secret } : {};
  if (cookie) headers.cookie = cookie;
  if (body) {
    headers.origin = origin;
    headers['content-type'] = 'application/json';
  }
  const response = await fetch(origin + path, {
    headers, method, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  console.log('Fixture Worker smoke', method, path, authorized ? 'authorized' : 'anonymous', response.status);
  assert.equal(response.status, status, 'Unexpected response for ' + path + ': ' +
    (await response.clone().text()).slice(0, 100));
  return response;
}

async function login(username) {
  const response = await check('/api/session', 200, { method: 'POST', body: { username, pin: '1379' } });
  const session = response.headers.get('set-cookie');
  assert.match(session, /; Secure/i);
  return { cookie: session.split(';')[0], user: await response.json() };
}

for (const path of ['/', '/app.js', '/api/session']) await check(path, 401, { authorized: false });
await check('/', 200);
await check('/app.js', 200);
await check('/api/session', 401);
const invalid = await check('/api/session', 401, { method: 'POST', body: { username: 'cf-preview-nonexistent', pin: '1234' } });
assert.match((await invalid.json()).error, /incorrect/i);

const intake = await login('cf-smoke-intake');
const auditor = await login('cf-smoke-auditor');
assert.equal(intake.user.role, 'intake');
assert.equal(auditor.user.role, 'auditor');
await check('/api/session', 200, { cookie: auditor.cookie });

const run = randomBytes(6).toString('hex');
const project = await (await check('/api/projects', 201, { cookie: intake.cookie, method: 'POST',
  body: { title: 'Worker smoke fixture ' + run, reference: run, contractor: 'Cloudflare fixture contractor',
    contract_amount: '100', barangay: 'Fixture barangay', municipality: 'Fixture municipality' },
})).json();
await check('/api/projects/' + project.id, 200, { cookie: intake.cookie });
await check('/api/contractors', 200, { cookie: intake.cookie });
const registration = await (await check('/api/transactions', 201, { cookie: intake.cookie, method: 'POST',
  body: { project_id: project.id, type: 'progress', reference: 'Fixture ' + run, assigned_auditor_id: auditor.user.id },
})).json();
const transactionPath = '/api/transactions/' + registration.id;
const record = await (await check(transactionPath, 200, { cookie: auditor.cookie })).json();
assert.ok(record.checklist.length);
const update = { revision: record.revision, items: [{ id: record.checklist[0].id, state: 'Checked' }] };
const options = { cookie: auditor.cookie, method: 'PATCH', body: update };
await check(transactionPath + '/checklist', 403, { ...options, cookie: intake.cookie });
await check(transactionPath + '/checklist', 200, options);
await check(transactionPath + '/checklist', 409, options);
const reloaded = await (await check(transactionPath, 200, { cookie: auditor.cookie })).json();
assert.equal(reloaded.checklist[0].state, 'Checked');
assert.ok(reloaded.history.some((event) => event.kind === 'checklist'));

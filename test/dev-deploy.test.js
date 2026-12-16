import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { uploadDev } from '../scripts/upload-dev.mjs';

const config = JSON.parse(readFileSync('wrangler.dev.jsonc'));
const account = '32fe69220226747e4ca255112089a0c1';
const revision = 'a'.repeat(40);
const metadata = {
  main_module: 'worker.js',
  bindings: [
    { name: 'HYPERDRIVE', type: 'hyperdrive', id: config.hyperdrive[0].id },
    { name: 'ASSETS', type: 'assets' },
    ...Object.entries(config.vars).map(([name, text]) => ({ name, text, type: 'plain_text' })),
  ],
};
const modules = [
  { name: 'worker.js', type: 'application/javascript+module', source: 'export default {}' },
  { name: './BAC Documentation.csv', type: 'text/plain', source: 'Requirements' },
];
const assets = { '/index.html': { hash: 'abc', size: 3, type: 'text/html', data: 'YWJj' } };
const payload = JSON.stringify({ revision, metadata, modules, assets });
const digest = createHash('sha256').update(payload).digest('hex');
const archive = gzipSync(payload).toString('base64');

function mock({ cached = false, database = 'infra_audit', aud = config.vars.PACCO_ACCESS_AUDIENCE } = {}) {
  const writes = [];
  const request = async options => {
    const { path, method } = options;
    if (method === 'GET') {
      if (path.endsWith('/subdomain')) return { result: { subdomain: 'garciano-eman' } };
      if (path.includes('/access/apps/')) return { result: {
        domain: new URL(config.vars.PACCO_ORIGIN).hostname, aud, policies: [{ decision: 'allow' }],
      } };
      if (path.includes('/hyperdrive/configs/')) return { result: {
        name: 'infra-audit', caching: { disabled: true },
        origin: { database, host: 'ep-aged-cherry-bi3dtq2m.c-5.ap-southeast-1.aws.neon.tech' },
      } };
    }
    writes.push(options);
    if (path.endsWith('/assets-upload-session')) {
      return { result: { buckets: cached ? [] : [['abc']], jwt: cached ? 'complete' : 'start' } };
    }
    if (path.endsWith('/assets/upload')) return { result: { jwt: 'complete' } };
    if (path.endsWith('/infra-audit-dev')) return { result: { id: config.name, deployment_id: 'published' } };
    if (path.endsWith('/infra-audit-dev/subdomain')) return { result: {} };
    assert.fail('Unexpected API route ' + path);
  };
  return { request, writes };
}

test('Dev shares the live database and keeps its own Worker, origin and Access audience', () => {
  const main = JSON.parse(readFileSync('wrangler.jsonc'));
  for (const key of ['main', 'assets', 'compatibility_flags', 'compatibility_date', 'rules', 'placement']) {
    assert.deepEqual(config[key], main[key]);
  }
  assert.deepEqual(config.hyperdrive, main.hyperdrive);
  assert.equal(config.vars.PACCO_DEVELOPMENT_FIXTURES, undefined);
  assert.equal(config.vars.PACCO_ORIGIN, 'https://infra-audit-dev.garciano-eman.workers.dev');
  assert.notEqual(config.vars.PACCO_ACCESS_AUDIENCE, main.vars.PACCO_ACCESS_AUDIENCE);
  assert.equal(config.name, 'infra-audit-dev');
});

test('Dev rejects a wrong account, digest, Access audience or database before any upload', async () => {
  const api = mock();
  await assert.rejects(uploadDev(api, 'wrong', archive, digest), /account/);
  await assert.rejects(uploadDev(api, account, archive, 'bad'), /digest/);
  assert.equal(api.writes.length, 0);
  for (const options of [{ aud: 'wrong' }, { database: 'infra_audit_worker_test' }]) {
    const other = mock(options);
    await assert.rejects(uploadDev(other, account, archive, digest), /Access|database/);
    assert.equal(other.writes.length, 0);
  }
});

for (const cached of [false, true]) {
  test('Dev publishes modules and ' + (cached ? 'cached' : 'new') + ' assets with revision evidence', async () => {
    const api = mock({ cached });
    const result = await uploadDev(api, account, archive, digest);
    assert.equal(result.deployment, 'published');
    const path = '/accounts/' + account + '/workers/scripts/infra-audit-dev';
    const [session, ...rest] = api.writes;
    assert.equal(session.path, path + '/assets-upload-session');
    assert.deepEqual(session.body.manifest, { '/index.html': { hash: 'abc', size: 3 } });
    if (!cached) {
      const upload = rest.shift();
      assert.equal(upload.headers.Authorization, 'Bearer start');
      assert.equal(await upload.body.get('abc').text(), assets['/index.html'].data);
    }
    const [publish, route] = rest;
    assert.equal(publish.path, path);
    assert.equal(publish.method, 'PUT');
    const sent = JSON.parse(publish.body.get('metadata'));
    assert.deepEqual(sent.assets, { jwt: 'complete', config: { run_worker_first: true } });
    assert.deepEqual(sent.bindings, metadata.bindings);
    assert.equal(sent.annotations['workers/message'], 'development ' + revision + ' sha256 ' + digest);
    for (const m of modules) assert.equal(await publish.body.get(m.name).text(), m.source);
    assert.equal(route.path, path + '/subdomain');
    assert.deepEqual(route.body, { enabled: true, previews_enabled: false });
  });
}

test('Switching Dev to live data leaves Preview drafts isolated even when row IDs match', async t => {
  const { checklistDraftStore } = await import('../public/checklist-draft.js');
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });
  const legacy = { revision: 1, items: [{ id: 12, state: 'Checked' }] };
  storage.set('pacco:checklist-draft:1:2', JSON.stringify(legacy));
  const live = checklistDraftStore(1, 2, 'infra_audit');
  assert.equal(live.read(), null);
  const edit = { revision: 1, items: [{ id: 12, state: 'N/A' }] };
  live.write(edit);
  assert.deepEqual(checklistDraftStore(1, 2, 'infra_audit').read(), edit);
  assert.deepEqual(checklistDraftStore(1, 2).read(), legacy);
});

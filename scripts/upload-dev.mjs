// Serialized into the connector program by prepare-dev.mjs. No Node dependencies.
export async function uploadDev(cloudflare, accountId, archive, digest) {
  if (accountId !== '32fe69220226747e4ca255112089a0c1') throw new Error('Wrong Cloudflare account.');
  const decode = value => Uint8Array.fromBase64
    ? Uint8Array.fromBase64(value) : Uint8Array.from(atob(value), c => c.charCodeAt(0));
  const stream = new Blob([decode(archive)]).stream().pipeThrough(new DecompressionStream('gzip'));
  const payload = await new Response(stream).arrayBuffer();
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', payload));
  if (Array.from(hash, n => n.toString(16).padStart(2, '0')).join('') !== digest) {
    throw new Error('Dev artifact digest mismatch.');
  }
  const { revision, metadata, modules, assets } = JSON.parse(new TextDecoder().decode(payload));
  const worker = 'infra-audit-dev';
  const host = worker + '.garciano-eman.workers.dev';
  const root = '/accounts/' + accountId;
  const path = root + '/workers/scripts/' + worker;
  const get = async route => (await cloudflare.request({ method: 'GET', path: root + route })).result;
  const binding = name => metadata.bindings.find(b => b.name === name);
  const id = binding('HYPERDRIVE')?.id;
  if (id !== '54736bb0d6074f479f99494185d87478' ||
      metadata.bindings.filter(b => b.type === 'hyperdrive').length !== 1 ||
      binding('PACCO_DEVELOPMENT_FIXTURES') || binding('ASSETS')?.type !== 'assets' ||
      binding('PACCO_ORIGIN')?.text !== 'https://' + host ||
      binding('PACCO_ACCESS_ISSUER')?.text !== 'https://small-snowflake-080c.cloudflareaccess.com' ||
      (await get('/workers/subdomain')).subdomain !== 'garciano-eman') {
    throw new Error('Unexpected Dev bindings or hostname.');
  }
  const app = await get('/access/apps/0b46e6a4-7f25-4e07-a899-f870b400b30b');
  if (app.domain !== host || !app.aud || app.aud !== binding('PACCO_ACCESS_AUDIENCE')?.text ||
      !app.policies?.some(p => p.decision === 'allow') || app.policies.some(p => p.decision === 'bypass')) {
    throw new Error('Unexpected Dev Access application or policy.');
  }
  const db = await get('/hyperdrive/configs/' + id);
  if (db.name !== 'infra-audit' || db.origin.host !== 'ep-aged-cherry-bi3dtq2m.c-5.ap-southeast-1.aws.neon.tech' ||
      db.origin.database !== 'infra_audit' || !db.caching?.disabled) {
    throw new Error('Unexpected Dev database or cache setting.');
  }

  const manifest = {};
  const files = new Map();
  for (const [url, file] of Object.entries(assets)) {
    manifest[url] = { hash: file.hash, size: file.size };
    files.set(file.hash, file);
  }
  const { result: session } = await cloudflare.request({
    method: 'POST', path: path + '/assets-upload-session', body: { manifest },
  });
  let jwt = session.buckets.length ? null : session.jwt;
  for (const bucket of session.buckets) {
    const body = new FormData();
    for (const key of bucket) {
      const file = files.get(key);
      if (!file) throw new Error('Unknown asset requested.');
      body.append(key, new Blob([file.data], { type: file.type }), key);
    }
    const { result } = await cloudflare.request({
      method: 'POST', path: root + '/workers/assets/upload', query: { base64: true },
      headers: { Authorization: 'Bearer ' + session.jwt }, body,
    });
    if (result.jwt) jwt = result.jwt;
  }
  if (!jwt) throw new Error('Asset upload did not complete.');
  metadata.assets = { jwt, config: { run_worker_first: true } };
  metadata.annotations = { 'workers/message': 'development ' + revision + ' sha256 ' + digest };
  const body = new FormData();
  body.append('metadata', JSON.stringify(metadata));
  for (const { name, type, source } of modules) body.append(name, new Blob([source], { type }), name);
  const { result } = await cloudflare.request({ method: 'PUT', path, body });
  if (result.id !== worker) throw new Error('Unexpected Worker in response.');
  await cloudflare.request({ method: 'POST', path: path + '/subdomain',
    body: { enabled: true, previews_enabled: false } });
  return { worker, revision, digest, deployment: result.deployment_id };
}

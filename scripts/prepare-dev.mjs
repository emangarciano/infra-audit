import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { uploadDev } from './upload-dev.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const output = '.cloudflare/infra-audit-dev-upload.js';
const bundle = '.cloudflare/dev.bundle';
const sha256 = data => createHash('sha256').update(data).digest('hex');

function checkSource(revision) {
  if (git('branch', '--show-current') !== 'development' ||
      git('status', '--porcelain', '--untracked-files=all') || git('rev-parse', 'HEAD') !== revision) {
    throw new Error('Prepare Dev from a clean, unchanged development branch.');
  }
  const [remote] = git('ls-remote', '--exit-code', 'https://github.com/emangarciano/infra-audit.git',
    'refs/heads/development').split(/\s+/);
  if (remote !== revision) throw new Error('HEAD must match the latest pushed development commit.');
}

function readAssets() {
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' };
  const assets = {};
  for (const entry of readdirSync('public', { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    const type = types[extname(path)];
    if (!entry.isFile() || !type) throw new Error('Unsupported asset: ' + path);
    const data = readFileSync(path);
    const hash = sha256(Buffer.concat([Buffer.from(type + '\n'), data])).slice(0, 32);
    assets['/' + path.slice('public/'.length).replaceAll('\\', '/')] =
      { hash, type, size: data.length, data: data.toString('base64') };
  }
  if (!assets['/index.html'] || !assets['/app.js']) throw new Error('Missing application assets.');
  return assets;
}

mkdirSync('.cloudflare', { recursive: true });
rmSync(output, { force: true });
const revision = git('rev-parse', 'HEAD');
checkSource(revision);
const config = JSON.parse(readFileSync('wrangler.dev.jsonc', 'utf8'));
if (config.name !== 'infra-audit-dev' || config.main !== 'src/worker.js' ||
    config.assets.directory !== './public' || config.assets.run_worker_first !== true ||
    !config.workers_dev || config.preview_urls !== false) throw new Error('Unexpected Dev configuration.');

execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run',
  '--config', 'wrangler.dev.jsonc', '--minify', '--outfile', bundle], { stdio: 'inherit' });

// Parse Wrangler's actual multipart output to retain import names, module types and bindings.
const bytes = readFileSync(bundle);
const boundary = bytes.toString('utf8', 2, bytes.indexOf(13));
const form = await new Response(bytes, {
  headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary },
}).formData();
const metadata = JSON.parse(form.get('metadata'));
const modules = [];
for (const [name, file] of form) {
  if (name === 'metadata') continue;
  if (!['application/javascript+module', 'text/plain'].includes(file.type)) {
    throw new Error('Unsupported module: ' + name);
  }
  modules.push({ name, type: file.type, source: await file.text() });
}
if (!form.has(metadata.main_module) || !modules.some(m => m.name.endsWith('BAC Documentation.csv'))) {
  throw new Error('Missing Worker entry point or BAC checklist.');
}
const payload = JSON.stringify({ revision, metadata, modules, assets: readAssets() });
const digest = sha256(payload);
const args = [gzipSync(payload).toString('base64'), digest].map(value => JSON.stringify(value));
const code = 'async () => (' + uploadDev.toString() + ')(cloudflare, accountId, ' + args.join(', ') + ')\n';
checkSource(revision);
writeFileSync(output, code);
console.log('Prepared', output, 'for', revision, 'SHA-256', digest);

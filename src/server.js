import { createApp } from './app.js';
import { connectDatabase } from './database.js';
import { loadReferences } from './references.js';

const development = process.argv.includes('--dev');
const publicPreview = development && process.argv.includes('--public-preview');
const previewIdleMs = 20 * 60 * 1000;
const previewKeepAliveMs = 4 * 60 * 1000;
let idleTimer;
let keepAliveTimer;

function recordActivity() {
  if (stopping) return;
  if (idleTimer) idleTimer.refresh();
  else idleTimer = setTimeout(expirePreview, previewIdleMs);
}

function expirePreview() {
  console.log('Public preview stopped after 20 minutes of inactivity.');
  // Stop Node's watch supervisor as well so edits cannot restart an expired preview.
  if (process.connected && process.env.WATCH_REPORT_DEPENDENCIES === '1') {
    process.kill(process.ppid, 'SIGTERM');
  } else {
    void stop();
  }
}

let stopping = false;
const host = development ? '127.0.0.1' : process.env.PACCO_HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3000);
if (development && !process.env.PACCO_DEV_DATABASE_URL) {
  throw new Error('Set PACCO_DEV_DATABASE_URL to a dedicated development PostgreSQL database.');
}
const preview = development ? (await import('../ops/dev-preview.js')).createPreview(port, {
  onActivity: publicPreview ? recordActivity : undefined,
}) : null;
const references = await loadReferences(development ? { PACCO_CHECKLIST_FILE: process.env.PACCO_CHECKLIST_FILE } : process.env);
const database = connectDatabase(development ? process.env.PACCO_DEV_DATABASE_URL : process.env.DATABASE_URL);
const app = createApp(database, references, {
  origin: development ? preview.origin : process.env.PACCO_ORIGIN,
  preview,
});
const server = app.listen(port, host, () => {
  console.log(`PACCO audit register listening on http://${host}:${port}`);
  if (preview?.origin) console.log(`Codespaces preview: ${preview.origin}`);
  if (publicPreview) {
    recordActivity();
    keepAliveTimer = setInterval(() => {
      console.log('Public preview is still running.');
    }, previewKeepAliveMs);
    void preview.publish();
  }
});
if (publicPreview) {
  server.prependListener('request', (req) => {
    if (req.url.startsWith('/api/')) recordActivity();
  });
}

async function stop() {
  if (stopping) return;
  stopping = true;
  clearTimeout(idleTimer);
  clearInterval(keepAliveTimer);
  await new Promise((resolve) => server.close(resolve));
  await database.close();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

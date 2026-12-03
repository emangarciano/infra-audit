import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';

const container = 'pacco-infra-audit-preview-db';
const run = promisify(execFile);
const connectionString = process.env.PACCO_DEV_DATABASE_URL;
const isStarting = (error) => ['ECONNREFUSED', 'ECONNRESET', '57P03'].includes(error.code);

async function checkDatabase() {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 1000 });
  try {
    await client.connect();
    await client.query('SELECT 1');
  } finally {
    await client.end();
  }
}

async function startPreviewDatabase() {
  if (!connectionString) return;
  const target = new URL(connectionString);
  if (!['127.0.0.1', 'localhost'].includes(target.hostname) ||
      target.port !== '55432' || target.pathname !== '/pacco_preview') return;

  try {
    await checkDatabase();
    return;
  } catch (error) {
    if (!isStarting(error)) throw error;
  }

  console.log(`Starting preview database container ${container}.`);
  try {
    await run('docker', ['start', container], { timeout: 15_000 });
  } catch {
    throw new Error(`Unable to start ${container}. Run "docker start ${container}" to check Docker and the existing container.`);
  }

  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      await checkDatabase();
      return;
    } catch (error) {
      if (!isStarting(error)) throw error;
      await delay(500);
    }
  }
  throw new Error('Preview PostgreSQL did not become ready. Check the container logs and the configured database port.');
}

try {
  await startPreviewDatabase();
} catch (error) {
  console.error(`Preview database startup failed: ${error.code || error.message}`);
  process.exitCode = 1;
}

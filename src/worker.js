import { AsyncLocalStorage } from 'node:async_hooks';
import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { httpServerHandler } from 'cloudflare:node';
import bacSource from '../docs/BAC Documentation.csv';
import { createApp, policy } from './app.js';
import { verifyAccess } from './worker-access.js';
import { connectDatabase } from './database.js';
import { loadReferences } from './references.js';

const requestDatabase = new AsyncLocalStorage();
const database = { transaction: (work) => requestDatabase.getStore().transaction(work) };
let application;
const handler = httpServerHandler(createServer(async (req, res) => {
  try {
    (await application)(req, res);
  } catch {
    res.writeHead(500).end();
  }
}));

function authorized(request, secret) {
  if (!secret) return false;
  const expected = Buffer.from('Bearer ' + secret);
  const supplied = Buffer.from(request.headers.get('authorization') ?? '');
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export default {
  async fetch(request, env, ctx) {
    let accessCheck = 'unavailable';
    const permitted = env.PACCO_ACCESS_AUDIENCE
      ? (ctx.access?.aud === env.PACCO_ACCESS_AUDIENCE ||
         await verifyAccess(request, env.PACCO_ACCESS_ISSUER, env.PACCO_ACCESS_AUDIENCE, (reason) => { accessCheck = reason; }))
      : authorized(request, env.PACCO_PREVIEW_KEY);
    if (!permitted) {
      return new Response(null, { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Pacco-Access-Check': accessCheck } });
    }

    const url = new URL(request.url);
    if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      headers.set('Cache-Control', 'no-store');
      headers.set('Content-Security-Policy', policy);
      headers.set('Referrer-Policy', 'same-origin');
      headers.set('X-Content-Type-Options', 'nosniff');
      return new Response(asset.body, { status: asset.status, headers });
    }

    application ??= loadReferences({ PACCO_DEVELOPMENT_FIXTURES: env.PACCO_DEVELOPMENT_FIXTURES }, { bacSource })
      .then((references) => createApp(database, references, { origin: env.PACCO_ORIGIN, serveStatic: false }));
    const connection = connectDatabase(env.HYPERDRIVE.connectionString, { checkMaintenance: () => false });
    try {
      return await requestDatabase.run(connection, () => handler.fetch(request, env, ctx));
    } finally {
      ctx.waitUntil(connection.close().catch(() => {}));
    }
  },
};

import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const publicFiles = new URL('../public/', import.meta.url);
const indexFile = new URL('index.html', publicFiles);
const run = promisify(execFile);

function isMissingTunnelPort(error) {
  return /error getting tunnel port.*404 Not Found/.test(error.stderr ?? '');
}

export function createPreview(port, { onActivity } = {}) {
  const { CODESPACE_NAME, GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN } = process.env;
  const codespacesHost = CODESPACE_NAME && GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN
    ? `${CODESPACE_NAME}-${port}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}`
    : undefined;
  const loopbackOrigins = new Set([`http://localhost:${port}`, `http://127.0.0.1:${port}`]);

  const instance = randomUUID();
  let revision = 0;
  const version = () => `${instance}:${revision}`;
  watch(publicFiles, { recursive: true, persistent: false }, () => { revision += 1; });

  return {
    origin: codespacesHost ? `https://${codespacesHost}` : undefined,
    async publish() {
      if (!codespacesHost) {
        console.error('Public preview requires GitHub Codespaces. The dev server is running locally.');
        return;
      }
      const codespace = ['-c', CODESPACE_NAME];
      const makePublic = () => run('gh', ['codespace', 'ports', 'visibility', `${port}:public`, ...codespace],
        { timeout: 30_000 });

      try {
        try {
          await makePublic();
        } catch (error) {
          if (!isMissingTunnelPort(error)) throw error;

          // A local port of 0 lets the CLI register the remote port without taking the app's port.
          const forwarder = spawn('gh', ['codespace', 'ports', 'forward', `${port}:0`, ...codespace],
            { stdio: ['ignore', 'ignore', 'inherit'] });
          const stopForwarding = () => forwarder.kill();
          process.once('exit', stopForwarding);
          forwarder.once('exit', () => process.off('exit', stopForwarding));

          const forwardingFailed = new Promise((_, reject) => {
            forwarder.once('error', reject);
            forwarder.once('exit', (code, signal) => {
              reject(new Error(`GitHub CLI port forwarding exited (${signal || code}).`));
            });
          });

          try {
            for (let attempt = 0; ; attempt += 1) {
              await Promise.race([delay(1_000), forwardingFailed]);
              try {
                await Promise.race([makePublic(), forwardingFailed]);
                break;
              } catch (error) {
                if (!isMissingTunnelPort(error) || attempt === 9) throw error;
              }
            }
          } catch (error) {
            stopForwarding();
            throw error;
          }
        }
        console.log(`Public Codespaces preview: https://${codespacesHost}`);
      } catch (error) {
        console.error(`Could not make Codespaces port ${port} public: ${error.message}`);
      }
    },
    acceptsOrigin(req, origin) {
      // Codespaces rewrites the browser origin to the upstream loopback origin.
      const forwardedHost = req.get('x-forwarded-host');
      return req.get('sec-fetch-site') === 'same-origin' && loopbackOrigins.has(origin) &&
        origin === `http://${req.get('host')}` && (!forwardedHost || forwardedHost === codespacesHost);
    },
    mount(app) {
      app.get(['/', '/index.html'], async (_req, res) => {
        onActivity?.();
        const currentVersion = version();
        const html = await readFile(indexFile, 'utf8');
        res.type('html').send(html.replace('</head>',
          `  <script defer src="/__dev/reload.js?version=${currentVersion}"></script>\n</head>`));
      });
      app.get('/__dev/version', (req, res) => {
        if (req.query.activity === '1') onActivity?.();
        res.type('text').send(version());
      });
      app.get('/__dev/reload.js', (_req, res) => res.type('js').send(`
        const loadedVersion = new URL(document.currentScript.src).searchParams.get('version');
        ${onActivity ? `
        let active = false;
        for (const event of ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart']) {
          document.addEventListener(event, (event) => {
            if (event.isTrusted) active = true;
          }, { capture: true, passive: true });
        }
        ` : ''}
        setTimeout(async function checkForChanges() {
          ${onActivity ? 'const reportActivity = active;\n          active = false;' : ''}
          try {
            const response = await fetch(${onActivity ? "reportActivity ? '/__dev/version?activity=1' : '/__dev/version'" : "'/__dev/version'"});
            if (response.ok && await response.text() !== loadedVersion) {
              location.reload();
              return;
            }
          } catch {
            // A backend edit can temporarily stop the development server.
          }
          setTimeout(checkForChanges, 1000);
        }, 1000);
      `));
    },
  };
}

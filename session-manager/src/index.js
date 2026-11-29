// claude-lab session manager entry point.
import Docker from 'dockerode';
import { config } from './config.js';
import { HaBridge } from './mqtt.js';
import { createServer } from './server.js';
import { createPreviewServer } from './preview-server.js';
import { Previews, parsePortRange } from './previews.js';
import { SessionManager } from './sessions.js';
import { Store } from './store.js';
import { loadServices, loadTemplates, readSecret } from './templates.js';
import { Services } from './services.js';
import { normalizeIp } from './auth.js';

const docker = new Docker();
const store = new Store(config.dataDir);

// Templates are re-read at most every 3 s, so edits to sessions/*.yaml apply without a restart.
let cache = { at: 0, templates: new Map(), errors: [] };
const refreshTemplates = () => {
  if (Date.now() - cache.at > 3000) cache = { at: Date.now(), ...loadTemplates(config.templatesDir, config.defaults) };
  return cache;
};
const getTemplates = () => refreshTemplates().templates;
const getTemplateErrors = () => refreshTemplates().errors;
// Service catalog (services.yaml), re-read at most every 3 s.
let svcCache = { at: 0, services: new Map(), errors: [] };
const refreshServices = () => {
  if (Date.now() - svcCache.at > 3000) svcCache = { at: Date.now(), ...loadServices(config.servicesFile) };
  return svcCache;
};
const getCatalog = () => refreshServices().services;

config.previewPorts = parsePortRange(config.previewPorts);
const sessions = new SessionManager({ docker, store, config, getTemplates });
const previews = new Previews({ store, config });
const services = new Services({ docker, store, sessions, previews, getCatalog });

// The control plane only answers on the manager's control-network address(es).
let controlIps = new Set();
async function detectControlIps() {
  try {
    const info = await docker.getContainer(config.managerContainer).inspect();
    const net = info.NetworkSettings.Networks[config.controlNetwork];
    if (net?.IPAddress) controlIps = new Set([normalizeIp(net.IPAddress)]);
    else console.warn(`[init] manager is not on network ${config.controlNetwork}; control-plane IP check disabled`);
  } catch (e) {
    console.warn(`[init] cannot inspect ${config.managerContainer} (${e.message}); control-plane IP check disabled`);
  }
}
const auth = () => ({
  apiToken: readSecret(config.secretsDir, 'manager/api_token'),
  controlIps,
  trustTailscaleHeaders: config.trustTailscaleHeaders,
  allowedTailscaleUsers: config.allowedTailscaleUsers,
});

async function main() {
  await detectControlIps();
  const { templates, errors } = refreshTemplates();
  console.log(`[init] templates: ${[...templates.keys()].join(', ') || '(none)'}${errors.length ? ` · errors: ${errors.join('; ')}` : ''}`);
  if (!auth().apiToken) console.warn('[init] no secrets/manager/api_token: the control plane relies on Tailscale identity headers only');

  await sessions.reconcile().catch(e => console.error(`[reconcile] ${e.message}`));
  setInterval(() => sessions.reconcile().catch(e => console.error(`[reconcile] ${e.message}`)), config.reconcileIntervalMs);

  new HaBridge({ config, store, sessions, getTemplates }).start();

  const server = createServer({ config, store, sessions, previews, services, getCatalog, getServiceErrors: () => refreshServices().errors, getTemplates, getTemplateErrors, auth });
  server.listen(config.port, () => console.log(`[init] listening on :${config.port} · public URL ${config.publicUrl} · control IPs [${[...controlIps].join(', ')}]`));

  for (const slot of config.previewPorts) {
    createPreviewServer({ slot, config, previews, auth }).listen(slot).on('error', e => console.error(`[preview] port ${slot}: ${e.message}`));
  }
  console.log(`[init] preview ports ${config.previewPorts[0]}-${config.previewPorts.at(-1)}`);

  const shutdown = () => { store.saveNow(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(e => { console.error(e); process.exit(1); });

// Attachable service containers (services.yaml): RabbitMQ, SQL Server, ... next to a session.
//
// A service runs on the host Docker engine (managed here, not by Claude) as cl-<session>-svc-<id>, on the
// session's internal network cl-<session>-svc with the network alias <id>. The network is Internal, so the
// service has no internet or LAN access; only the session (and the manager, for UI previews) can reach it.
// Claude learns about services from /workspace/.claude-lab/services.md, which the cl-hook script feeds into
// the conversation on the next prompt.
import { tarFile } from './files.js';
import { SessionError, names } from './sessions.js';
import { parseMemory } from './templates.js';

const LABEL = 'io.claude-lab';
export const CONTEXT_FILE = ['.claude-lab', 'services.md'];

/** Markdown given to Claude describing the attached services. */
export function servicesContext(attached, catalog) {
  if (!attached.length) return '# Services\n\nNo services are attached to this session (any previously attached ones were removed).\n';
  const lines = [
    '# Services attached to this session',
    '',
    'These containers run next to this session on a private network. Reach them by host name; they are not on localhost',
    'and not on the session\'s Docker engine. The user manages them (attach/remove), so do not try to start or stop them.',
    '',
  ];
  for (const a of attached) {
    const svc = catalog.get(a.id) || a;
    const ports = (svc.ports || []).length ? ` Ports: ${svc.ports.join(', ')}.` : '';
    lines.push(`- **${a.id}** (\`${svc.image}\`, host \`${a.id}\`): ${svc.description || 'no description'}${ports}`);
  }
  return lines.join('\n') + '\n';
}

export class Services {
  constructor({ docker, store, sessions, previews, getCatalog }) {
    this.docker = docker;
    this.store = store;
    this.sessions = sessions;
    this.previews = previews;
    this.getCatalog = getCatalog;
  }

  async add(name, id) {
    const s = this.store.get(name);
    if (!s) throw new SessionError(`no session "${name}"`, 404);
    if (s.container !== 'running') throw new SessionError('session is not running; start it first', 409);
    const svc = this.getCatalog().get(id);
    if (!svc) throw new SessionError(`unknown service "${id}" (see services.yaml)`, 404);
    if ((s.services || []).some(x => x.id === id)) throw new SessionError(`service "${id}" is already attached`, 409);

    const n = names(name);
    const subnet = await this.sessions.ensureServiceNetwork(name);
    await this._joinSession(name, subnet);
    await this._pull(svc.image);

    const c = await this.docker.createContainer({
      name: n.service(id),
      Image: svc.image,
      Hostname: id,
      Env: Object.entries(svc.env).map(([k, v]) => `${k}=${v}`),
      ...(svc.command ? { Cmd: svc.command } : {}),
      Labels: { [`${LABEL}.session`]: name, [`${LABEL}.role`]: 'service', [`${LABEL}.service`]: id },
      HostConfig: {
        RestartPolicy: { Name: 'unless-stopped' },
        Memory: parseMemory(svc.memory),
        NanoCpus: Math.round(svc.cpus * 1e9),
      },
      NetworkingConfig: { EndpointsConfig: { [n.svcNet]: { Aliases: [id] } } },
    });
    await c.start();

    const entry = { id, image: svc.image, ui: svc.ui, addedAt: new Date().toISOString() };
    this.store.upsert(name, { services: [...(this.store.get(name).services || []), entry] });
    if (svc.ui) await this.previews.open(name, { port: svc.ui, target: 'service', service: id }).catch(e => console.warn(`[service] ${name}/${id} UI preview: ${e.message}`));
    await this.writeContext(name);
    return entry;
  }

  async remove(name, id) {
    const s = this.store.get(name);
    if (!s) throw new SessionError(`no session "${name}"`, 404);
    if (!(s.services || []).some(x => x.id === id)) throw new SessionError(`service "${id}" is not attached`, 404);
    await this.docker.getContainer(names(name).service(id)).remove({ force: true, v: true }).catch(e => { if (e.statusCode !== 404) throw e; });
    const previews = (s.previews || []).filter(p => !(p.target === 'service' && p.service === id));
    this.store.upsert(name, { services: s.services.filter(x => x.id !== id), previews });
    await this.writeContext(name).catch(e => console.warn(`[service] ${name}: cannot update services.md: ${e.message}`));
  }

  /** Writes /workspace/.claude-lab/services.md (read by the cl-hook script and Claude). */
  async writeContext(name) {
    const text = servicesContext(this.store.get(name)?.services || [], this.getCatalog());
    await this.docker.getContainer(names(name).session).putArchive(tarFile(CONTEXT_FILE, Buffer.from(text)), { path: '/workspace' });
  }

  /** Connects the session container to the services network and allows that subnet in its egress firewall. */
  async _joinSession(name, subnet) {
    const n = names(name);
    await this.docker.getNetwork(n.svcNet).connect({ Container: n.session, EndpointConfig: { Aliases: ['claude'] } }).catch(e => {
      if (!(e.statusCode === 403 || /already exists/i.test(e.message || ''))) throw e;
    });
    if (!subnet) return;
    // The firewall was set up at start-up; open the new subnet now (after a restart it is picked up automatically).
    const r = await this.sessions._exec(n.session, ['sh', '-c', 'iptables -C OUTPUT -d "$S" -j ACCEPT 2>/dev/null || iptables -I OUTPUT 1 -d "$S" -j ACCEPT'], { env: [`S=${subnet}`], user: 'root' });
    if (r.exitCode !== 0) throw new SessionError(`cannot open the services network in the session firewall: ${r.stderr}`, 500);
  }

  async _pull(image) {
    try { await this.docker.getImage(image).inspect(); return; } catch { /* not present */ }
    console.log(`[service] pulling ${image}`);
    const stream = await this.docker.pull(image);
    await new Promise((resolve, reject) => this.docker.modem.followProgress(stream, err => (err ? reject(err) : resolve())));
  }
}

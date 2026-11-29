// Web previews: a fixed pool of manager ports (default 9001-9010), each forwarding to one port of one
// session, either the session container itself or its Docker engine (for ports published by containers
// Claude starts). Allocations live on the session record (session.previews), so they survive restarts and
// disappear with the session.
import net from 'node:net';
import { SessionError, names } from './sessions.js';

export const TARGETS = ['session', 'docker', 'service'];

/** Container host name a preview forwards to. */
export function previewHost(name, { target, service }) {
  if (target === 'docker') return names(name).dind;
  if (target === 'service') return names(name).service(service);
  return names(name).session;
}

export function parsePortRange(spec) {
  const m = String(spec || '').match(/^(\d+)(?:-(\d+))?$/);
  if (!m) throw new Error(`invalid PREVIEW_PORTS "${spec}"`);
  const a = Number(m[1]), b = Number(m[2] || m[1]);
  if (!(a > 0 && b >= a && b < 65536 && b - a < 100)) throw new Error(`invalid PREVIEW_PORTS "${spec}"`);
  return Array.from({ length: b - a + 1 }, (_, i) => a + i);
}

/** URL of a preview slot, derived from the public URL (same host, slot port). */
export function previewUrl(publicUrl, slot) {
  const u = new URL(publicUrl);
  u.port = String(slot);
  u.pathname = '/';
  return u.toString();
}

export class Previews {
  constructor({ store, config }) {
    this.store = store;
    this.config = config;
    this.slots = config.previewPorts;
  }

  /** slot -> {name, port, target} for every allocated preview. */
  allocations() {
    const m = new Map();
    for (const s of this.store.list()) for (const p of s.previews || []) m.set(p.slot, { name: s.name, ...p });
    return m;
  }

  resolve(slot) {
    const a = this.allocations().get(slot);
    if (!a) return null;
    const s = this.store.get(a.name);
    if (!s) return null;
    const host = previewHost(a.name, a);
    return { ...a, host, url: `http://${host}:${a.port}` };
  }

  async open(name, { port, target = 'session', service } = {}) {
    const s = this.store.get(name);
    if (!s) throw new SessionError(`no session "${name}"`, 404);
    port = Number(port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SessionError('port must be 1-65535');
    if (!TARGETS.includes(target)) throw new SessionError(`target must be one of ${TARGETS.join(', ')}`);
    if (target === 'session' && port === 7681) throw new SessionError('port 7681 is the session terminal');
    if (target === 'docker' && s.docker === false) throw new SessionError('this session has no Docker engine');
    if (target === 'service' && !(s.services || []).some(x => x.id === service)) throw new SessionError(`service "${service}" is not attached`);
    if (target !== 'service') service = undefined;

    const existing = (s.previews || []).find(p => p.port === port && p.target === target && p.service === service);
    let entry = existing;
    if (!entry) {
      const used = this.allocations();
      const slot = this.slots.find(x => !used.has(x));
      if (!slot) throw new SessionError(`all ${this.slots.length} preview ports are in use; close one first`, 429);
      entry = { slot, port, target, ...(service ? { service } : {}), createdAt: new Date().toISOString() };
      this.store.upsert(name, { previews: [...(s.previews || []), entry] });
    }
    const host = previewHost(name, entry);
    const listening = await this.probe(host, port);
    return { ...entry, url: previewUrl(this.config.publicUrl, entry.slot), listening };
  }

  close(name, { slot, port, target } = {}) {
    const s = this.store.get(name);
    if (!s) throw new SessionError(`no session "${name}"`, 404);
    const before = s.previews || [];
    const after = before.filter(p => !((slot && p.slot === Number(slot)) || (port && p.port === Number(port) && (!target || p.target === target))));
    if (after.length === before.length) throw new SessionError('no such preview', 404);
    this.store.upsert(name, { previews: after });
    return after;
  }

  probe(host, port, timeoutMs = 1500) {
    return new Promise(resolve => {
      const sock = net.connect({ host, port });
      const done = ok => { sock.destroy(); resolve(ok); };
      sock.setTimeout(timeoutMs, () => done(false));
      sock.once('connect', () => done(true));
      sock.once('error', () => done(false));
    });
  }
}

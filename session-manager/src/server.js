// HTTP control plane: REST API, Claude Code hook receiver, ttyd reverse proxy and the web UI.
// Web previews are served by preview-server.js.
import http from 'node:http';
import httpProxy from 'http-proxy';
import { authorize, safeEqual } from './auth.js';
import { safeFileName } from './files.js';
import { listRepos, parseGitPath, serveGit } from './git-http.js';
import { applyHook } from './hooks.js';
import { SessionError, names } from './sessions.js';
import { publicSession } from './store.js';
import { serveTerminalPage } from './terminal-page.js';
import { renderUi } from './ui.js';

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new SessionError('body too large', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new SessionError('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new SessionError(`file larger than ${Math.round(limit / 1048576)} MB`, 413)); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * Cross-site request guard. Preview pages are served from the same host name on other ports, so the
 * browser sends the manager's cookie (and tailscale serve adds the identity headers) to requests they
 * make. State-changing requests and WebSocket upgrades must therefore come from the manager's own origin.
 */
export function originAllowed(req, publicUrl) {
  const origin = req.headers.origin;
  if (!origin) return true; // not a browser cross-origin request (curl, the CLI, HA)
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  const allowed = new Set([new URL(publicUrl).origin, `http://${host}`, `https://${host}`, 'http://localhost:8080', 'http://127.0.0.1:8080']);
  return allowed.has(origin);
}

export function createServer({ config, store, sessions, previews, services, getCatalog, getServiceErrors, getTemplates, getTemplateErrors, auth }) {
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: false });
  proxy.on('error', (e, req, res) => {
    if (res && typeof res.writeHead === 'function' && !res.headersSent) json(res, 502, { error: `terminal unavailable: ${e.message}` });
    else res?.destroy?.();
  });

  const terminalTarget = name => `http://${names(name).session}:7681`;
  const sessionFromPath = url => url.match(/^\/s\/([a-z0-9-]+)(\/|$)/)?.[1];

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (p === '/healthz') return json(res, 200, { ok: true });

    // Hook receiver: authenticated by the per-session hook token, reachable from session networks.
    let m = p.match(/^\/hooks\/([a-z0-9-]+)$/);
    if (m && req.method === 'POST') {
      const s = store.get(m[1]);
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!s || !s.hookToken || !safeEqual(token, s.hookToken)) return json(res, 403, { error: 'bad hook token' });
      const payload = await readBody(req);
      console.log(`[hook] ${s.name} ${payload.hook_event_name || '?'}${payload.tool_name ? ' ' + payload.tool_name : ''}${payload.prompt ? ' prompt=' + JSON.stringify(String(payload.prompt).slice(0, 120)) : ''}`);
      const { patch, events } = applyHook(s, payload);
      store.upsert(s.name, patch);
      for (const ev of events) store.event(s.name, ev);
      return json(res, 200, { ok: true });
    }

    // Previews requested from inside the session (the cl-preview command), same hook token.
    m = p.match(/^\/hooks\/([a-z0-9-]+)\/previews$/);
    if (m && req.method === 'POST') {
      const s = store.get(m[1]);
      const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      if (!s || !s.hookToken || !safeEqual(token, s.hookToken)) return json(res, 403, { error: 'bad hook token' });
      const body = await readBody(req);
      const action = body.action || 'open';
      console.log(`[preview] ${s.name} ${action} ${body.port || body.slot || ''} ${body.target || ''}`);
      if (action === 'open') return json(res, 200, await previews.open(s.name, body));
      if (action === 'close') { previews.close(s.name, body); return json(res, 200, { ok: true }); }
      if (action === 'list') return json(res, 200, { previews: publicSession(store.get(s.name), config.publicUrl).previews });
      return json(res, 400, { error: 'action must be open, close or list' });
    }

    // Everything else is the control plane.
    const a = authorize(req, auth());
    if (p === '/login' && req.method === 'GET') {
      const token = url.searchParams.get('token') || '';
      if (!safeEqual(token, auth().apiToken || '\0')) return json(res, 401, { error: 'invalid token' });
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      res.writeHead(302, { 'Set-Cookie': `cl_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000${secure}`, Location: '/' });
      return res.end();
    }
    if (!a.ok) return json(res, a.status, { error: a.reason });
    if (!['GET', 'HEAD'].includes(req.method) && !originAllowed(req, config.publicUrl)) {
      return json(res, 403, { error: `cross-origin request from ${req.headers.origin} refused` });
    }

    // Read-only git fetch from a session workspace (git-http.js). git sends no Origin header.
    const g = parseGitPath(p, req.method, url.search.slice(1));
    if (g) {
      const text = (status, msg) => { res.writeHead(status, { 'Content-Type': 'text/plain' }); res.end(msg + '\n'); };
      if (g.error) return text(g.status, g.error);
      const s = store.get(g.session);
      if (!s) return text(404, `no session "${g.session}"`);
      if (s.container !== 'running') return text(409, `session "${g.session}" is not running; start it first`);
      const body = req.method === 'POST' ? await readRaw(req, 64 * 1048576) : Buffer.alloc(0);
      console.log(`[git] ${a.who} fetch ${g.session}/${g.folder} ${g.rest}`);
      return serveGit(sessions.docker, names(g.session).session, { ...g, req, query: url.search.slice(1), body }, res);
    }
    m = p.match(/^\/api\/sessions\/([a-z0-9-]+)\/git$/);
    if (m && req.method === 'GET') {
      const repos = await listRepos(sessions, m[1]);
      return json(res, 200, { remote: m[1], repos: repos.map(r => ({ ...r, url: `${config.publicUrl}/git/${m[1]}/${r.folder}` })) });
    }

    const name = sessionFromPath(p);
    if (name) {
      if (!store.has(name)) return json(res, 404, { error: `no session "${name}"` });
      // ttyd's page, with working copy to the clipboard (terminal-page.js).
      if (req.method === 'GET' && new RegExp(`^/s/${name}/(index\\.html)?$`).test(p)) return serveTerminalPage(terminalTarget(name), req, res);
      return proxy.web(req, res, { target: terminalTarget(name) });
    }

    if (p === '/' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderUi());
    }

    if (p === '/api/templates' && req.method === 'GET') {
      return json(res, 200, { templates: [...getTemplates().values()], errors: getTemplateErrors() });
    }
    if (p === '/api/sessions' && req.method === 'GET') {
      return json(res, 200, { sessions: store.list().map(s => publicSession(s, config.publicUrl)), maxRunning: config.maxRunningSessions, uploadLimitBytes: config.uploadLimitBytes, user: a.who });
    }
    if (p === '/api/services' && req.method === 'GET') {
      return json(res, 200, { services: [...getCatalog().values()].map(({ env, ...rest }) => rest), errors: getServiceErrors() });
    }
    if (p === '/api/sessions' && req.method === 'POST') {
      const body = await readBody(req);
      let s = await sessions.create(body);
      // Services listed in the template are attached right away; a failure is reported on the session.
      for (const id of getTemplates().get(s.template)?.services || []) {
        try { await services.add(s.name, id); } catch (e) { s = store.upsert(s.name, { error: `service ${id}: ${e.message}` }); }
      }
      return json(res, 201, publicSession(store.get(s.name), config.publicUrl));
    }
    let sm = p.match(/^\/api\/sessions\/([a-z0-9-]+)\/services(?:\/([a-z][a-z0-9-]*))?$/);
    if (sm) {
      const [, sname, id] = sm;
      if (!store.has(sname)) return json(res, 404, { error: `no session "${sname}"` });
      if (!id && req.method === 'GET') return json(res, 200, { services: store.get(sname).services || [] });
      if (!id && req.method === 'POST') {
        const body = await readBody(req);
        const r = await services.add(sname, String(body.id || ''));
        console.log(`[service] ${sname} + ${r.id}`);
        return json(res, 201, r);
      }
      if (id && req.method === 'DELETE') { await services.remove(sname, id); console.log(`[service] ${sname} - ${id}`); return json(res, 200, { ok: true }); }
    }

    // Previews, uploads and repositories.
    m = p.match(/^\/api\/sessions\/([a-z0-9-]+)\/previews(?:\/(\d+))?$/);
    if (m) {
      const [, sname, slot] = m;
      if (!store.has(sname)) return json(res, 404, { error: `no session "${sname}"` });
      if (!slot && req.method === 'GET') return json(res, 200, { previews: publicSession(store.get(sname), config.publicUrl).previews });
      if (!slot && req.method === 'POST') return json(res, 200, await previews.open(sname, await readBody(req)));
      if (slot && req.method === 'DELETE') { previews.close(sname, { slot }); return json(res, 200, { ok: true }); }
    }
    m = p.match(/^\/api\/sessions\/([a-z0-9-]+)\/files$/);
    if (m && req.method === 'POST') {
      let rel = url.searchParams.get('path') || '';
      const fname = url.searchParams.get('name');
      if (!rel || rel.endsWith('/')) {
        if (!fname) return json(res, 400, { error: 'give ?path=dir/file.ext, or ?path=dir/&name=file.ext' });
        try { rel = (rel || 'uploads/') + safeFileName(fname); } catch (e) { return json(res, 400, { error: e.message }); }
      }
      // Streamed into the container; the size is checked before any of the body is read.
      const size = Number(req.headers['content-length']);
      if (!Number.isSafeInteger(size) || size < 0) return json(res, 411, { error: 'Content-Length is required' });
      if (size > config.uploadLimitBytes) {
        res.setHeader('Connection', 'close');
        return json(res, 413, { error: `file is ${Math.round(size / 1048576)} MB; the limit is ${Math.round(config.uploadLimitBytes / 1048576)} MB (UPLOAD_LIMIT_MB)` });
      }
      const r = await sessions.uploadStream(m[1], rel, req, size);
      console.log(`[upload] ${m[1]} ${r.path} (${r.size} bytes)`);
      return json(res, 201, r);
    }
    m = p.match(/^\/api\/sessions\/([a-z0-9-]+)\/repos$/);
    if (m && req.method === 'POST') {
      const body = await readBody(req);
      const r = await sessions.pullRepo(m[1], body);
      console.log(`[repo] ${m[1]} ${body.repo} -> ${r.path}`);
      return json(res, 200, r);
    }

    m = p.match(/^\/api\/sessions\/([a-z0-9-]+)(?:\/([a-z]+))?$/);
    if (m) {
      const [, sname, action] = m;
      if (!action && req.method === 'GET') {
        const s = store.get(sname);
        if (!s) return json(res, 404, { error: `no session "${sname}"` });
        return json(res, 200, publicSession(s, config.publicUrl));
      }
      if (!action && req.method === 'DELETE') {
        await sessions.remove(sname, { keepVolumes: url.searchParams.get('keepVolumes') === 'true' });
        return json(res, 200, { ok: true });
      }
      if (action === 'screen' && req.method === 'GET') {
        return json(res, 200, { screen: await sessions.capture(sname, Number(url.searchParams.get('lines') || 60)) });
      }
      if (req.method === 'POST') {
        const body = await readBody(req);
        switch (action) {
          case 'prompt': await sessions.prompt(sname, body.text); return json(res, 200, { ok: true });
          case 'keys': await sessions.sendKeys(sname, body.keys); return json(res, 200, { ok: true });
          case 'stop': return json(res, 200, publicSession(await sessions.stop(sname), config.publicUrl));
          case 'start': return json(res, 200, publicSession(await sessions.start(sname), config.publicUrl));
          case 'restart': return json(res, 200, publicSession(await sessions.restart(sname), config.publicUrl));
          case 'ack': return json(res, 200, publicSession(store.upsert(sname, { needsAttention: false }), config.publicUrl));
          default: break;
        }
      }
    }
    return json(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      const status = e instanceof SessionError ? e.status : 500;
      if (status >= 500) console.error(`[http] ${req.method} ${req.url}: ${e.stack || e.message}`);
      if (!res.headersSent) json(res, status, { error: e.message });
    });
  });

  // WebSocket upgrades (ttyd terminal).
  server.on('upgrade', (req, socket, head) => {
    const name = sessionFromPath(new URL(req.url, 'http://x').pathname);
    const a = authorize(req, auth());
    if (!name || !a.ok || !store.has(name) || !originAllowed(req, config.publicUrl)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
    proxy.ws(req, socket, head, { target: terminalTarget(name) });
  });

  return server;
}

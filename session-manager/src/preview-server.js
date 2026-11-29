// One HTTP server per web-preview port. Authenticates like the control plane, then forwards the request
// (and WebSocket upgrades, for hot reload) to the port the slot is mapped to inside a session.
import http from 'node:http';
import httpProxy from 'http-proxy';
import { authorize, parseCookies, safeEqual } from './auth.js';

const escHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const page = (res, status, title, body) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${escHtml(title)}</title>` +
    `<body style="font:15px/1.5 ui-monospace,Consolas,monospace;background:#010d05;color:#1aff80;padding:24px"><h2>${escHtml(title)}</h2>${body}</body>`);
};

/**
 * Removes manager credentials before a request is forwarded to code running in a session, and makes it look
 * local to the dev server (Host/Origin = localhost:<port>), which Vite, Next.js and similar accept by default.
 */
export function sanitizePreviewRequest(req, { apiToken, port }) {
  const h = req.headers;
  if (h.cookie) {
    const kept = Object.entries(parseCookies(h.cookie)).filter(([k]) => k !== 'cl_token').map(([k, v]) => `${k}=${encodeURIComponent(v)}`);
    if (kept.length) h.cookie = kept.join('; '); else delete h.cookie;
  }
  const bearer = (h.authorization || '').match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer && apiToken && safeEqual(bearer, apiToken)) delete h.authorization;
  for (const k of Object.keys(h)) if (k.startsWith('tailscale-')) delete h[k];
  h['x-forwarded-host'] = h['x-forwarded-host'] || h.host || '';
  h.host = `localhost:${port}`;
  if (h.origin) h.origin = `http://localhost:${port}`;
  if (h.referer) {
    try { const r = new URL(h.referer); h.referer = `http://localhost:${port}${r.pathname}${r.search}`; } catch { delete h.referer; }
  }
}

/** Turns absolute redirects to the dev server's own address into relative ones. */
export function rewriteLocation(location, { host, port }) {
  try {
    const u = new URL(location);
    if ([`localhost:${port}`, `127.0.0.1:${port}`, `0.0.0.0:${port}`, `${host}:${port}`].includes(u.host)) return `${u.pathname}${u.search}${u.hash}`;
  } catch { /* already relative */ }
  return location;
}

export function createPreviewServer({ slot, config, previews, auth }) {
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: false });
  proxy.on('proxyRes', (pres, req) => {
    const t = req._clTarget;
    if (!t) return;
    if (pres.headers.location) pres.headers.location = rewriteLocation(pres.headers.location, t);
    const sc = pres.headers['set-cookie'];
    if (sc) pres.headers['set-cookie'] = sc.filter(c => !/^\s*cl_token=/i.test(c));
  });
  proxy.on('error', (e, req, res) => {
    const t = req._clTarget;
    if (res && typeof res.writeHead === 'function' && !res.headersSent) {
      page(res, 502, 'Preview not reachable',
        `<p>Nothing answered on <b>${escHtml(t ? `${t.host}:${t.port}` : '?')}</b> (${escHtml(e.code || e.message)}).</p>` +
        '<p>Is the server running, and listening on <b>0.0.0.0</b> rather than localhost? For example <code>npm run dev -- --host 0.0.0.0</code>.</p>');
    } else res?.destroy?.();
  });

  const lookup = req => {
    const a = authorize(req, auth());
    if (!a.ok) return { error: a };
    const t = previews.resolve(slot);
    return t ? { t } : { none: true };
  };

  const server = http.createServer((req, res) => {
    const { error, none, t } = lookup(req);
    if (error) {
      return page(res, error.status, 'Sign in required',
        `<p>${escHtml(error.reason)}.</p><p>Open <a style="color:#1aff80" href="${escHtml(config.publicUrl)}/">${escHtml(config.publicUrl)}</a> first ` +
        '(over Tailscale you are signed in automatically; locally use /login?token=…), then reload this page.</p>');
    }
    if (none) return page(res, 404, `No preview on port ${slot}`, '<p>Open one with <code>cl-preview &lt;port&gt;</code> inside a session, or from the web UI.</p>');
    req._clTarget = t;
    sanitizePreviewRequest(req, { apiToken: auth().apiToken, port: t.port });
    proxy.web(req, res, { target: t.url });
  });
  server.on('upgrade', (req, socket, head) => {
    const { error, none, t } = lookup(req);
    if (error || none) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
    req._clTarget = t;
    sanitizePreviewRequest(req, { apiToken: auth().apiToken, port: t.port });
    proxy.ws(req, socket, head, { target: t.url });
  });
  return server;
}

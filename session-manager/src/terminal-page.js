// Clipboard support for the ttyd terminal page. The manager serves ttyd's index.html with this script added.
//
// ttyd's own copy-on-select calls document.execCommand("copy") and shows "Copied" whether or not anything was
// copied (it often is not: the terminal lost focus, the user gesture expired, or the page is in an iframe).
// And a plain drag in tmux (mouse mode) is tmux's selection: tmux sends it to the terminal as an OSC 52
// sequence, which ttyd's xterm.js ignores. This script:
//  - handles OSC 52, so a tmux selection (plain drag) and Claude Code's own copy reach the browser clipboard;
//  - copies an xterm.js selection (Shift+drag) on mouse release with the Clipboard API;
//  - reports what really happened, instead of ttyd's unconditional "Copied".
import http from 'node:http';
import zlib from 'node:zlib';

export const CLIPBOARD_SCRIPT = `<script>
(() => {
  let box;
  const toast = (msg, ok) => {
    if (!box) { box = document.createElement('div'); box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:99999;padding:6px 10px;border-radius:6px;font:13px system-ui,sans-serif;color:#fff;max-width:70vw;pointer-events:none;transition:opacity .3s'; document.body.appendChild(box); }
    box.textContent = msg; box.style.background = ok ? '#2f8f5b' : '#c0392b'; box.style.opacity = '1';
    clearTimeout(box.t); box.t = setTimeout(() => { box.style.opacity = '0'; }, ok ? 1200 : 6000);
  };
  let lastText = '', lastAt = 0;
  const write = async text => {
    if (!text) return;
    const now = Date.now();
    if (text === lastText && now - lastAt < 1000) return; // the same selection arrives by both routes
    lastText = text; lastAt = now;
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied ' + text.length + ' characters', true);
    } catch (e) {
      toast('Not copied: the browser blocked clipboard access (' + (e && e.message || e) + ')' +
        (window.top !== window ? '. Inside Home Assistant, open the terminal in its own tab.' : '. Click the terminal and try again.'), false);
    }
  };
  const decode = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
  const start = setInterval(() => {
    const t = window.term;
    if (!t || !t.parser) return;
    clearInterval(start);
    // OSC 52: "Pc;Pd" where Pd is base64 text, or "?" (a read request, which is never answered).
    t.parser.registerOscHandler(52, data => {
      const b64 = data.slice(data.indexOf(';') + 1);
      if (b64 && b64 !== '?') { try { write(decode(b64)); } catch (e) { toast('Not copied: bad clipboard data', false); } }
      return true;
    });
    // ttyd's copy-on-select: stop its execCommand copy; the mouseup handler below copies instead.
    const exec = document.execCommand.bind(document);
    document.execCommand = (cmd, ...rest) => (String(cmd).toLowerCase() === 'copy' ? true : exec(cmd, ...rest));
    document.addEventListener('mouseup', () => { if (t.hasSelection()) write(t.getSelection()); }, true);
    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'c' && t.hasSelection()) { e.preventDefault(); write(t.getSelection()); }
    }, true);
  }, 100);
})();
</script>`;

/** Adds the clipboard script to ttyd's page (before </body>, or at the end). */
export function injectClipboard(html) {
  const i = html.lastIndexOf('</body>');
  return i < 0 ? html + CLIPBOARD_SCRIPT : html.slice(0, i) + CLIPBOARD_SCRIPT + html.slice(i);
}

/** Fetches ttyd's index page from `target` and sends it to `res` with the clipboard script added. */
export function serveTerminalPage(target, req, res) {
  return new Promise((resolve, reject) => {
    const up = http.get(new URL(req.url, target), { headers: { 'Accept-Encoding': 'gzip' } }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('error', reject);
      r.on('end', () => {
        try {
          let body = Buffer.concat(chunks);
          if (r.statusCode !== 200 || !/text\/html/.test(r.headers['content-type'] || '')) {
            res.writeHead(r.statusCode, r.headers); res.end(body); return resolve();
          }
          if (r.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
          const page = Buffer.from(injectClipboard(body.toString('utf8')));
          const gzipOk = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
          const final = gzipOk ? zlib.gzipSync(page) : page;
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
            ...(gzipOk ? { 'Content-Encoding': 'gzip' } : {}), 'Content-Length': final.length,
          });
          res.end(final); resolve();
        } catch (e) { reject(e); }
      });
    });
    up.on('error', reject);
  });
}

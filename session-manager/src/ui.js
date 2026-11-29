// Single-page web UI served at "/". Vanilla JS; works on a phone and inside a Home Assistant iframe.
export function renderUi() {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Claude Lab</title>
<style>
:root{--bg:#f6f6f4;--card:#fff;--ink:#1d1d1b;--muted:#6b6b66;--line:#e2e1dc;--accent:#c96442;--ok:#2f8f5b;--warn:#c98a1b;--bad:#c0392b}
@media (prefers-color-scheme:dark){:root{--bg:#1b1b1a;--card:#262624;--ink:#ecebe6;--muted:#a3a29c;--line:#3a3936}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,-apple-system,Segoe UI,sans-serif}
header{display:flex;align-items:center;gap:12px;padding:14px 16px;border-bottom:1px solid var(--line)}
header h1{font-size:18px;margin:0;flex:1}main{max-width:980px;margin:0 auto;padding:16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:12px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.grow{flex:1;min-width:0}
.name{font-weight:600;font-size:16px}.muted{color:var(--muted);font-size:13px}
.pill{font-size:12px;padding:2px 8px;border-radius:99px;border:1px solid var(--line)}
.pill.working{color:var(--accent);border-color:var(--accent)}.pill.idle,.pill.waiting{color:var(--ok);border-color:var(--ok)}
.pill.stopped,.pill.exited{color:var(--muted)}.pill.error{color:var(--bad);border-color:var(--bad)}.pill.starting{color:var(--warn);border-color:var(--warn)}
.bell{color:var(--accent);font-weight:600;font-size:13px}
pre{white-space:pre-wrap;word-break:break-word;background:var(--bg);border-radius:8px;padding:10px;margin:10px 0 0;font:13px/1.4 ui-monospace,Consolas,monospace;max-height:320px;overflow:auto}
input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:8px}
textarea{width:100%;min-height:60px}button,.btn{font:inherit;font-size:14px;padding:7px 12px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer;text-decoration:none}
button.primary,.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.danger{color:var(--bad)}
.err{color:var(--bad);font-size:13px;min-height:1em}a{color:var(--accent)}
.ok{color:var(--ok);font-size:13px;white-space:pre-wrap;margin-top:6px}
.tools{margin-top:10px;padding-top:10px;border-top:1px dashed var(--line)}.tools .row{margin-top:6px}.tools label{font-size:13px;color:var(--muted);min-width:64px}
.pv{display:inline-flex;align-items:center;gap:4px;font-size:13px;border:1px solid var(--line);border-radius:99px;padding:2px 4px 2px 10px}.pv button{padding:0 6px;border:0;font-size:13px}
.card.drop{outline:2px dashed var(--accent)}input.small{width:96px}
</style></head><body>
<header><h1>Claude Lab</h1><span class="muted" id="summary"></span></header>
<main>
  <div id="sessions"></div>
  <div class="card">
    <div class="name">New session</div>
    <div class="row" style="margin-top:10px">
      <select id="tpl"></select>
      <input id="nm" placeholder="name (optional)" pattern="[a-z0-9-]+" class="grow">
      <input id="rp" placeholder="repo: owner/name (optional)" class="grow">
    </div>
    <textarea id="pr" placeholder="Initial prompt (optional)" style="margin-top:8px"></textarea>
    <div class="row" style="margin-top:8px"><button class="primary" id="create">Create</button><span class="err" id="cerr"></span></div>
  </div>
</main>
<script>
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const api = async (path, opts = {}) => {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const open = new Set(); const drafts = {}; const tools = new Set(); const vals = {}; const notes = {}; let catalog = [];
const loadCatalog = () => api('/api/services').then(r => { catalog = r.services; }).catch(() => {});
const saveVals = () => document.querySelectorAll('[data-k]').forEach(i => { vals[i.closest('.card').dataset.n + '/' + i.dataset.k] = i.type === 'checkbox' ? i.checked : i.value; });
const val = (n, k, d) => esc(vals[n + '/' + k] ?? d ?? '');
function toolsHtml(s, running) {
  const n = s.name;
  return '<div class="tools">' +
    '<div class="row"><label>Preview</label><input class="small" data-k="port" placeholder="port" inputmode="numeric" value="' + val(n, 'port') + '">' +
      '<label style="min-width:0"><input type="checkbox" data-k="docker"' + (vals[n + '/docker'] ? ' checked' : '') + (s.docker === false ? ' disabled' : '') + '> on Docker engine</label>' +
      '<button data-a="pvopen">Open preview</button></div>' +
    '<div class="row"><label>Upload</label><input class="grow" data-k="dir" placeholder="folder in /workspace" value="' + val(n, 'dir', 'uploads') + '">' +
      '<input type="file" multiple data-a="upload" style="max-width:230px"></div>' +
    '<div class="row"><label>Repo</label><input class="grow" data-k="repo" placeholder="owner/name or git URL" value="' + val(n, 'repo') + '">' +
      '<input class="small" data-k="branch" placeholder="branch" value="' + val(n, 'branch') + '">' +
      '<input class="small" data-k="folder" placeholder="folder" value="' + val(n, 'folder') + '">' +
      '<button data-a="pull"' + (running ? '' : ' disabled title="Start the session first"') + '>Clone / pull</button></div>' +
    '<div class="row"><label>Services</label>' +
      (s.services || []).map(x => '<span class="pv">' + esc(x.id) + '<button title="Remove service (deletes its data)" data-a="svcrm" data-id="' + esc(x.id) + '">×</button></span>').join('') +
      '<select data-k="svc">' + catalog.filter(c => !(s.services || []).some(x => x.id === c.id)).map(c => '<option value="' + esc(c.id) + '"' + (vals[n + '/svc'] === c.id ? ' selected' : '') + ' title="' + esc(c.description) + '">' + esc(c.id) + ' (' + esc(c.image) + ')</option>').join('') + '</select>' +
      '<button data-a="svcadd"' + (running ? '' : ' disabled title="Start the session first"') + '>Attach</button></div>' +
    '<div class="muted" style="margin-top:6px">Services come from services.yaml; Claude is told about them on its next prompt. Tip: drop files anywhere on this card to upload them.</div>' +
    (notes[n] ? '<div class="ok">' + esc(notes[n]) + '</div>' : '') +
  '</div>';
}
async function uploadFiles(n, files) {
  const dir = String(vals[n + '/dir'] ?? 'uploads').replace(/^\\/+|\\/+$/g, '');
  const done = [];
  for (const f of files) {
    notes[n] = 'Uploading ' + f.name + '…'; render();
    const r = await fetch('/api/sessions/' + n + '/files?path=' + encodeURIComponent((dir ? dir + '/' : '') + f.name), { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(f.name + ': ' + (j.error || r.statusText));
    done.push(j.path);
  }
  notes[n] = 'Uploaded ' + done.join(', ');
}
function card(s) {
  const running = s.container === 'running';
  const prs = (s.prs || []).map(u => '<a href="' + esc(u) + '" target="_blank">' + esc(u.replace('https://github.com/', '')) + '</a>').join(' ');
  return '<div class="card" data-n="' + esc(s.name) + '">' +
    '<div class="row"><span class="name">' + esc(s.name) + '</span><span class="pill ' + esc(s.status) + '">' + esc(s.status) + '</span>' +
    (s.needsAttention ? '<span class="bell">needs you</span>' : '') + '<span class="grow"></span>' +
    '<span class="muted">' + esc(s.repo || '') + (s.branch ? ' @ ' + esc(s.branch) : '') + '</span></div>' +
    (s.status === 'working' && s.lastTool ? '<div class="muted" style="margin-top:6px">' + esc(s.lastTool) + '</div>' : '') +
    (s.lastNotification && s.status === 'waiting' ? '<div class="muted" style="margin-top:6px">' + esc(s.lastNotification) + '</div>' : '') +
    (s.lastMessage ? '<pre>' + esc(s.lastMessage) + '</pre>' : '') +
    (prs ? '<div class="muted" style="margin-top:6px">PRs: ' + prs + '</div>' : '') +
    (s.error ? '<div class="err">' + esc(s.error) + '</div>' : '') +
    ((s.previews || []).length ? '<div class="row" style="margin-top:8px">' + s.previews.map(p =>
      '<span class="pv"><a href="' + esc(p.url) + '" target="_blank">Preview ' + (p.target === 'docker' ? 'docker:' : ':') + p.port + '</a>' +
      '<button title="Close preview" data-a="pvclose" data-slot="' + p.slot + '">×</button></span>').join('') + '</div>' : '') +
    (running ? '<div class="row" style="margin-top:10px"><input class="grow" data-a="text" placeholder="Message Claude…" value="' + esc(drafts[s.name] || '') + '"><button class="primary" data-a="send">Send</button></div>' : '') +
    '<div class="row" style="margin-top:8px">' +
      (running ? '<a class="btn" href="' + esc('/s/' + s.name + '/') + '" target="_blank">Terminal</a><button data-a="interrupt">Interrupt</button><button data-a="screen">' + (open.has(s.name) ? 'Hide screen' : 'Screen') + '</button><button data-a="stop">Stop</button>'
               : '<button data-a="start">Start</button>') +
      '<button data-a="tools">' + (tools.has(s.name) ? 'Hide tools' : 'Tools') + '</button>' +
      '<span class="grow"></span><button class="danger" data-a="delete">Delete</button></div>' +
    (tools.has(s.name) ? toolsHtml(s, running) : '') +
    (open.has(s.name) ? '<pre data-screen>loading…</pre>' : '') +
    '<div class="err" data-err></div></div>';
}
let last = null;
function render() {
  if (!last) return;
  const { sessions, maxRunning, user } = last;
  document.querySelectorAll('[data-a=text]').forEach(i => { drafts[i.closest('.card').dataset.n] = i.value; });
  saveVals();
  const ae = document.activeElement;
  const focused = ae?.dataset?.a === 'text' ? [ae.closest('.card').dataset.n, '[data-a=text]']
    : ae?.dataset?.k && ae.type !== 'checkbox' ? [ae.closest('.card').dataset.n, '[data-k="' + ae.dataset.k + '"]'] : null;
  $('#sessions').innerHTML = sessions.map(card).join('') || '<p class="muted">No sessions yet.</p>';
  $('#summary').textContent = sessions.filter(s => s.container === 'running').length + '/' + maxRunning + ' running · ' + user;
  if (focused) { const i = document.querySelector('[data-n="' + focused[0] + '"] ' + focused[1]); if (i) { i.focus(); i.setSelectionRange(i.value.length, i.value.length); } }
}
async function refresh() {
  try {
    last = await api('/api/sessions');
    render();
    for (const n of open) {
      const el = document.querySelector('[data-n="' + n + '"] [data-screen]');
      if (el) api('/api/sessions/' + n + '/screen').then(r => { el.textContent = r.screen; el.scrollTop = el.scrollHeight; }).catch(e => { el.textContent = e.message; });
    }
  } catch (e) { $('#summary').textContent = e.message; }
}
document.addEventListener('click', async ev => {
  const b = ev.target.closest('[data-a]'); if (!b || b.tagName === 'INPUT' || b.tagName === 'A') return;
  const c = b.closest('.card'); const n = c?.dataset.n; const a = b.dataset.a; const err = c?.querySelector('[data-err]');
  saveVals();
  try {
    if (a === 'send') { const i = c.querySelector('[data-a=text]'); await api('/api/sessions/' + n + '/prompt', { method: 'POST', body: { text: i.value } }); drafts[n] = ''; i.value = ''; }
    else if (a === 'interrupt') await api('/api/sessions/' + n + '/keys', { method: 'POST', body: { keys: 'Escape' } });
    else if (a === 'screen') { open.has(n) ? open.delete(n) : open.add(n); }
    else if (a === 'tools') { if (tools.has(n)) tools.delete(n); else { tools.add(n); await loadCatalog(); } }
    else if (a === 'svcadd') {
      const id = vals[n + '/svc'] || catalog.find(c => !(last.sessions.find(x => x.name === n)?.services || []).some(x => x.id === c.id))?.id;
      if (!id) throw new Error('no service selected');
      b.disabled = true; notes[n] = 'Attaching ' + id + ' (the first time, the image is downloaded; this can take a few minutes)…'; render();
      try { await api('/api/sessions/' + n + '/services', { method: 'POST', body: { id } }); notes[n] = id + ' attached. Claude will be told on its next prompt.'; }
      catch (e) { notes[n] = ''; throw e; }
    }
    else if (a === 'svcrm') {
      if (!confirm('Remove ' + b.dataset.id + ' from ' + n + '? Its data is deleted.')) return;
      await api('/api/sessions/' + n + '/services/' + b.dataset.id, { method: 'DELETE' }); notes[n] = b.dataset.id + ' removed.';
    }
    else if (a === 'pvclose') await api('/api/sessions/' + n + '/previews/' + b.dataset.slot, { method: 'DELETE' });
    else if (a === 'pvopen') {
      const win = window.open('', '_blank'); // opened synchronously so popup blockers allow it
      try {
        const r = await api('/api/sessions/' + n + '/previews', { method: 'POST', body: { port: Number(vals[n + '/port']), target: vals[n + '/docker'] ? 'docker' : 'session' } });
        notes[n] = 'Preview ' + r.url + (r.listening ? '' : ' (nothing is listening on that port yet; start the server bound to 0.0.0.0)');
        if (win) win.location = r.url;
      } catch (e) { win?.close(); throw e; }
    }
    else if (a === 'pull') {
      b.disabled = true; notes[n] = 'Cloning ' + vals[n + '/repo'] + '…'; render();
      try {
        const r = await api('/api/sessions/' + n + '/repos', { method: 'POST', body: { repo: vals[n + '/repo'], branch: vals[n + '/branch'] || undefined, dir: vals[n + '/folder'] || undefined } });
        notes[n] = r.output;
      } catch (e) { notes[n] = ''; throw e; }
    }
    else if (a === 'delete') { if (!confirm('Delete session ' + n + ' and its workspace?')) return; await api('/api/sessions/' + n, { method: 'DELETE' }); }
    else await api('/api/sessions/' + n + '/' + a, { method: 'POST' });
    refresh();
  } catch (e) { if (err) err.textContent = e.message; }
});
async function uploadTo(c, files) {
  const n = c.dataset.n; tools.add(n);
  try { await uploadFiles(n, files); } catch (e) { notes[n] = ''; render(); const err = document.querySelector('[data-n="' + n + '"] [data-err]'); if (err) err.textContent = e.message; return; }
  refresh();
}
document.addEventListener('change', ev => { if (ev.target.dataset?.a === 'upload') { saveVals(); uploadTo(ev.target.closest('.card'), [...ev.target.files]); } });
document.addEventListener('dragover', ev => { const c = ev.target.closest?.('.card[data-n]'); if (c) { ev.preventDefault(); c.classList.add('drop'); } });
document.addEventListener('dragleave', ev => { const c = ev.target.closest?.('.card[data-n]'); if (c && !c.contains(ev.relatedTarget)) c.classList.remove('drop'); });
document.addEventListener('drop', ev => {
  const c = ev.target.closest?.('.card[data-n]'); if (!c) return;
  ev.preventDefault(); c.classList.remove('drop'); saveVals();
  if (ev.dataTransfer.files.length) uploadTo(c, [...ev.dataTransfer.files]);
});
document.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.dataset?.a === 'text') ev.target.closest('.card').querySelector('[data-a=send]').click(); });
$('#create').onclick = async () => {
  $('#cerr').textContent = ''; $('#create').disabled = true;
  try { await api('/api/sessions', { method: 'POST', body: { template: $('#tpl').value, name: $('#nm').value || undefined, repo: $('#rp').value.trim() || undefined, prompt: $('#pr').value || undefined } }); $('#nm').value = ''; $('#rp').value = ''; $('#pr').value = ''; refresh(); }
  catch (e) { $('#cerr').textContent = e.message; } finally { $('#create').disabled = false; }
};
api('/api/templates').then(({ templates, errors }) => {
  $('#tpl').innerHTML = templates.map(t => '<option value="' + esc(t.id) + '">' + esc(t.id) + (t.description ? ' – ' + esc(t.description) : '') + '</option>').join('');
  if (errors.length) $('#cerr').textContent = 'Template errors: ' + errors.join('; ');
});
refresh(); setInterval(refresh, 4000);
</script></body></html>`;
}

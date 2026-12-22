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
  <input type="file" id="picker" multiple hidden>
  <div class="card">
    <div class="name">New session</div>
    <div class="row" style="margin-top:10px">
      <select id="tpl"></select>
      <input id="nm" placeholder="name (optional)" pattern="[a-z0-9-]+" class="grow">
      <input id="rp" placeholder="repo: owner/name (optional)" class="grow">
    </div>
    <div class="muted" id="tplinfo" style="margin-top:6px"></div>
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
const open = new Set(); const drafts = {}; const tools = new Set(); const vals = {}; const notes = {}; const errs = {}; const busy = {}; let pickFor = null; let catalog = [];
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
      '<button data-a="pick"' + (busy[n] ? ' disabled' : '') + '>' + (busy[n] === 'upload' ? 'Uploading…' : 'Choose files…') + '</button></div>' +
    '<div class="row"><label>Repo</label><input class="grow" data-k="repo" placeholder="owner/name or git URL" value="' + val(n, 'repo') + '">' +
      '<input class="small" data-k="branch" placeholder="branch" value="' + val(n, 'branch') + '">' +
      '<input class="small" data-k="folder" placeholder="folder" value="' + val(n, 'folder') + '">' +
      '<button data-a="pull"' + (!running ? ' disabled title="Start the session first"' : busy[n] ? ' disabled' : '') + '>' + (busy[n] === 'pull' ? 'Working…' : 'Clone / pull') + '</button></div>' +
    '<div class="row"><label>Laptop</label><button data-a="gitremotes"' + (!running ? ' disabled title="Start the session first"' : '') + '>Fetch commands</button>' +
      '<span class="muted">fetch the session commits into your own clone, review, push from there</span></div>' +
    '<div class="row"><label>Services</label>' +
      (s.services || []).map(x => '<span class="pv">' + esc(x.id) + '<button title="Remove service (deletes its data)" data-a="svcrm" data-id="' + esc(x.id) + '">×</button></span>').join('') +
      '<select data-k="svc">' + catalog.filter(c => !(s.services || []).some(x => x.id === c.id)).map(c => '<option value="' + esc(c.id) + '"' + (vals[n + '/svc'] === c.id ? ' selected' : '') + ' title="' + esc(c.description) + '">' + esc(c.id) + ' (' + esc(c.image) + ')</option>').join('') + '</select>' +
      '<button data-a="svcadd"' + (!running ? ' disabled title="Start the session first"' : busy[n] ? ' disabled' : '') + '>Attach</button></div>' +
    '<div class="muted" style="margin-top:6px">Services come from services.yaml; Claude is told about them on its next prompt. Tip: drop files anywhere on this card to upload them.</div>' +
    (notes[n] ? '<div class="ok">' + esc(notes[n]) + '</div>' : '') +
  '</div>';
}
async function uploadFiles(n, files) {
  const dir = String(vals[n + '/dir'] ?? 'uploads').replace(/^\\/+|\\/+$/g, '');
  const done = [];
  const limit = last?.uploadLimitBytes;
  const big = limit ? files.filter(f => f.size > limit) : [];
  if (big.length) throw new Error(big.map(f => f.name + ' is ' + Math.round(f.size / 1048576) + ' MB').join(', ') + '; the upload limit is ' + Math.round(limit / 1048576) + ' MB (UPLOAD_LIMIT_MB)');
  for (const f of files) {
    notes[n] = 'Uploading ' + f.name + ' (' + (f.size / 1048576).toFixed(1) + ' MB)…'; render();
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
    '<div class="err" data-err>' + esc(errs[s.name] || '') + '</div></div>';
}
let last = null; let lastHtml = '';
function render() {
  if (!last) return;
  const { sessions, maxRunning, user } = last;
  document.querySelectorAll('[data-a=text]').forEach(i => { drafts[i.closest('.card').dataset.n] = i.value; });
  saveVals();
  const ae = document.activeElement;
  const focused = ae?.dataset?.a === 'text' ? [ae.closest('.card').dataset.n, '[data-a=text]']
    : ae?.dataset?.k && ae.type !== 'checkbox' ? [ae.closest('.card').dataset.n, '[data-k="' + ae.dataset.k + '"]'] : null;
  const html = sessions.map(card).join('') || '<p class="muted">No sessions yet.</p>';
  $('#summary').textContent = sessions.filter(s => s.container === 'running').length + '/' + maxRunning + ' running · ' + user;
  if (html === lastHtml) return;
  lastHtml = html; $('#sessions').innerHTML = html;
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
  const c = b.closest('.card'); const n = c?.dataset.n; const a = b.dataset.a;
  saveVals();
  if (a === 'pick') { pickFor = n; $('#picker').click(); return; }
  if (n) { errs[n] = ''; render(); }
  try {
    if (a === 'send') { const i = c.querySelector('[data-a=text]'); await api('/api/sessions/' + n + '/prompt', { method: 'POST', body: { text: i.value } }); drafts[n] = ''; i.value = ''; }
    else if (a === 'interrupt') await api('/api/sessions/' + n + '/keys', { method: 'POST', body: { keys: 'Escape' } });
    else if (a === 'screen') { open.has(n) ? open.delete(n) : open.add(n); }
    else if (a === 'tools') { if (tools.has(n)) tools.delete(n); else { tools.add(n); await loadCatalog(); } }
    else if (a === 'svcadd') {
      const id = vals[n + '/svc'] || catalog.find(c => !(last.sessions.find(x => x.name === n)?.services || []).some(x => x.id === c.id))?.id;
      if (!id) throw new Error('no service selected');
      busy[n] = 'svc'; notes[n] = 'Attaching ' + id + ' (the first time, the image is downloaded; this can take a few minutes)…'; render();
      try { await api('/api/sessions/' + n + '/services', { method: 'POST', body: { id } }); notes[n] = id + ' attached. Claude will be told on its next prompt.'; }
      catch (e) { notes[n] = ''; throw e; } finally { delete busy[n]; }
    }
    else if (a === 'svcrm') {
      if (!confirm('Remove ' + b.dataset.id + ' from ' + n + '? Its data is deleted.')) return;
      await api('/api/sessions/' + n + '/services/' + b.dataset.id, { method: 'DELETE' }); notes[n] = b.dataset.id + ' removed.';
    }
    else if (a === 'gitremotes') {
      const r = await api('/api/sessions/' + n + '/git');
      if (!r.repos.length) throw new Error('no git repositories directly under /workspace');
      notes[n] = ['In your clone of the repository on your laptop (read-only: pushing to the session is refused):'].concat(r.repos.map(x => [
        '', '# ' + x.folder + ' (session is on ' + x.branch + ': ' + x.head + ')',
        'git remote add ' + r.remote + ' ' + x.url,
        'git fetch ' + r.remote,
        'git log --oneline origin/HEAD..' + r.remote + '/' + x.branch,
        'git diff origin/HEAD...' + r.remote + '/' + x.branch + ' -- .github/workflows',
        'git push origin ' + r.remote + '/' + x.branch + ':refs/heads/' + x.branch].join('\\n'))).join('\\n');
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
      const repo = String(vals[n + '/repo'] || '').trim();
      if (!repo) throw new Error('enter a repo (owner/name or git URL)');
      busy[n] = 'pull'; notes[n] = 'Cloning / pulling ' + repo + '…'; render();
      try {
        const r = await api('/api/sessions/' + n + '/repos', { method: 'POST', body: { repo, branch: String(vals[n + '/branch'] || '').trim() || undefined, dir: String(vals[n + '/folder'] || '').trim() || undefined } });
        notes[n] = r.output;
      } catch (e) { notes[n] = ''; throw e; } finally { delete busy[n]; }
    }
    else if (a === 'delete') { if (!confirm('Delete session ' + n + ' and its workspace?')) return; await api('/api/sessions/' + n, { method: 'DELETE' }); }
    else await api('/api/sessions/' + n + '/' + a, { method: 'POST' });
    refresh();
  } catch (e) { if (n) { errs[n] = e.message; render(); } else alert(e.message); }
});
async function uploadTo(n, files) {
  if (!n || !files.length) return;
  if (busy[n]) { errs[n] = 'wait for the current ' + busy[n] + ' to finish'; return render(); }
  tools.add(n); errs[n] = ''; busy[n] = 'upload';
  try { await uploadFiles(n, files); } catch (e) { notes[n] = ''; errs[n] = e.message; } finally { delete busy[n]; }
  render(); refresh();
}
$('#picker').addEventListener('change', ev => { const files = [...ev.target.files]; ev.target.value = ''; const n = pickFor; pickFor = null; uploadTo(n, files); });
// Dropping a file outside a card must not make the browser navigate away to it.
document.addEventListener('dragover', ev => { ev.preventDefault(); const c = ev.target.closest?.('.card[data-n]'); if (c) c.classList.add('drop'); });
document.addEventListener('dragleave', ev => { const c = ev.target.closest?.('.card[data-n]'); if (c && !c.contains(ev.relatedTarget)) c.classList.remove('drop'); });
document.addEventListener('drop', ev => {
  ev.preventDefault();
  const c = ev.target.closest?.('.card[data-n]'); if (!c) return;
  c.classList.remove('drop'); saveVals();
  if (ev.dataTransfer.files.length) uploadTo(c.dataset.n, [...ev.dataTransfer.files]);
});
document.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target.dataset?.a === 'text') ev.target.closest('.card').querySelector('[data-a=send]').click(); });
$('#create').onclick = async () => {
  $('#cerr').textContent = ''; $('#create').disabled = true;
  try { await api('/api/sessions', { method: 'POST', body: { template: $('#tpl').value, name: $('#nm').value || undefined, repo: $('#rp').value.trim() || undefined, prompt: $('#pr').value || undefined } }); $('#nm').value = ''; $('#rp').value = ''; $('#pr').value = ''; refresh(); }
  catch (e) { $('#cerr').textContent = e.message; } finally { $('#create').disabled = false; }
};
let templates = [];
const showTpl = () => {
  const t = templates.find(x => x.id === $('#tpl').value);
  const parts = [];
  if (t?.repos?.length) parts.push('Clones ' + t.repos.map(r => r.repo + (r.branch ? '@' + r.branch : '') + ' → /workspace/' + r.folder).join(', '));
  if (t?.context) parts.push('Context: ' + t.context.split('\\n')[0].slice(0, 120) + (t.context.length > 120 || t.context.includes('\\n') ? '…' : ''));
  $('#tplinfo').textContent = parts.join(' · ');
};
$('#tpl').addEventListener('change', showTpl);
api('/api/templates').then(r => {
  templates = r.templates; const errors = r.errors;
  $('#tpl').innerHTML = templates.map(t => '<option value="' + esc(t.id) + '">' + esc(t.id) + (t.description ? ' – ' + esc(t.description) : '') + '</option>').join('');
  if (errors.length) $('#cerr').textContent = 'Template errors: ' + errors.join('; ');
  showTpl();
});
refresh(); setInterval(refresh, 4000);
</script></body></html>`;
}

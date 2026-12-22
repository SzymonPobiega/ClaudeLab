import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFileName, tarFile, workspaceSegments } from '../src/files.js';
import { Previews, parsePortRange, previewUrl } from '../src/previews.js';
import { rewriteLocation, sanitizePreviewRequest } from '../src/preview-server.js';
import { originAllowed } from '../src/server.js';
import { Store, publicSession } from '../src/store.js';

test('workspace paths stay inside /workspace', () => {
  assert.deepEqual(workspaceSegments('uploads/a b.png'), ['uploads', 'a b.png']);
  assert.deepEqual(workspaceSegments('/workspace/x/./y'), ['x', 'y']);
  assert.deepEqual(workspaceSegments('dir\\file.txt'), ['dir', 'file.txt']);
  for (const bad of ['', '/', '/etc/passwd', '../x', 'a/../../b', 'a\u0000b', 'x/'.repeat(130)]) {
    assert.throws(() => workspaceSegments(bad), undefined, bad);
  }
  assert.equal(safeFileName('C:\\Users\\me\\shot.png'), 'shot.png');
  assert.throws(() => safeFileName('..'));
});

test('tar archive extracts with directories and contents', { skip: !hasTar() }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cltar-'));
  const segs = ['uploads', 'deep', 'x'.repeat(90), 'hello world.txt'];
  fs.writeFileSync(path.join(dir, 'a.tar'), tarFile(segs, Buffer.from('hi there\n')));
  execFileSync('tar', ['-xf', 'a.tar'], { cwd: dir });
  assert.equal(fs.readFileSync(path.join(dir, ...segs), 'utf8'), 'hi there\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

function hasTar() {
  try { execFileSync('tar', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

test('preview port range and URLs', () => {
  assert.deepEqual(parsePortRange('9001-9003'), [9001, 9002, 9003]);
  assert.deepEqual(parsePortRange('9005'), [9005]);
  assert.throws(() => parsePortRange('9010-9001'));
  assert.equal(previewUrl('https://msi.example.ts.net', 9001), 'https://msi.example.ts.net:9001/');
  assert.equal(previewUrl('http://localhost:8080', 9002), 'http://localhost:9002/');
});

test('preview slots are allocated, reused, freed and published', async () => {
  const store = new Store(null);
  store.upsert('a', { docker: true });
  store.upsert('b', { docker: false });
  const pv = new Previews({ store, config: { previewPorts: [9001, 9002], publicUrl: 'https://h.ts.net' } });
  pv.probe = async () => false;
  const p1 = await pv.open('a', { port: 5173 });
  assert.equal(p1.slot, 9001);
  assert.equal(p1.url, 'https://h.ts.net:9001/');
  assert.equal(p1.listening, false);
  assert.equal((await pv.open('a', { port: 5173 })).slot, 9001, 'same port reuses the slot');
  const p2 = await pv.open('b', { port: 3000 });
  assert.equal(p2.slot, 9002);
  await assert.rejects(pv.open('a', { port: 8080, target: 'docker' }), /in use/);
  await assert.rejects(pv.open('b', { port: 80, target: 'docker' }), /no Docker engine/);
  await assert.rejects(pv.open('a', { port: 7681 }), /terminal/);
  await assert.rejects(pv.open('a', { port: 99999 }), /port/);
  assert.deepEqual(pv.resolve(9001), { name: 'a', slot: 9001, port: 5173, target: 'session', createdAt: p1.createdAt, host: 'cl-a', url: 'http://cl-a:5173' });
  assert.equal(publicSession(store.get('a'), 'https://h.ts.net').previews[0].url, 'https://h.ts.net:9001/');
  pv.close('a', { port: 5173 });
  assert.equal(pv.resolve(9001), null);
  store.remove('b');
  assert.equal(pv.resolve(9002), null, 'deleting a session frees its slots');
  const p3 = await pv.open('a', { port: 8080, target: 'docker' });
  assert.equal(pv.resolve(p3.slot).host, 'cl-a-dind');
});

test('preview requests lose manager credentials and look local', () => {
  const req = { headers: {
    host: 'h.ts.net:9001', cookie: 'cl_token=secret; theme=dark', authorization: 'Bearer secret',
    'tailscale-user-login': 'me@example.com', origin: 'https://h.ts.net:9001', referer: 'https://h.ts.net:9001/a?b=1',
  } };
  sanitizePreviewRequest(req, { apiToken: 'secret', port: 5173 });
  assert.equal(req.headers.cookie, 'theme=dark');
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers['tailscale-user-login'], undefined);
  assert.equal(req.headers.host, 'localhost:5173');
  assert.equal(req.headers.origin, 'http://localhost:5173');
  assert.equal(req.headers.referer, 'http://localhost:5173/a?b=1');

  const own = { headers: { authorization: 'Bearer app-token', cookie: 'cl_token=secret' } };
  sanitizePreviewRequest(own, { apiToken: 'secret', port: 3000 });
  assert.equal(own.headers.authorization, 'Bearer app-token', 'app credentials are kept');
  assert.equal(own.headers.cookie, undefined);

  assert.equal(rewriteLocation('http://localhost:5173/login?x=1', { host: 'cl-a', port: 5173 }), '/login?x=1');
  assert.equal(rewriteLocation('http://cl-a:5173/', { host: 'cl-a', port: 5173 }), '/');
  assert.equal(rewriteLocation('https://github.com/login', { host: 'cl-a', port: 5173 }), 'https://github.com/login');
  assert.equal(rewriteLocation('/relative', { host: 'cl-a', port: 5173 }), '/relative');
});

test('control plane refuses cross-origin writes from preview pages', () => {
  const pub = 'https://h.ts.net';
  const r = (origin, host = 'h.ts.net') => ({ headers: { origin, host } });
  assert.equal(originAllowed({ headers: {} }, pub), true, 'no Origin: CLI / curl');
  assert.equal(originAllowed(r('https://h.ts.net'), pub), true);
  assert.equal(originAllowed(r('https://h.ts.net', '127.0.0.1:8080'), pub), true, 'tailscale may rewrite Host');
  assert.equal(originAllowed(r('http://localhost:8080', 'localhost:8080'), pub), true);
  assert.equal(originAllowed(r('https://h.ts.net:9001'), pub), false);
  assert.equal(originAllowed(r('http://localhost:9001', 'localhost:8080'), pub), false);
  assert.equal(originAllowed(r('https://evil.example'), pub), false);
});

test('normalizeRepo cleans up pasted repository references', async () => {
  const { normalizeRepo, REPO_RE } = await import('../src/sessions.js');
  const cases = {
    'owner/repo': 'owner/repo',
    '  owner/repo \n': 'owner/repo',
    'github.com/owner/repo': 'owner/repo',
    'https://github.com/owner/repo/': 'owner/repo',
    'https://github.com/owner/repo.git': 'owner/repo',
    'https://github.com/owner/my.repo/tree/main/docs': 'owner/my.repo',
    'https://gitlab.com/owner/repo.git': 'https://gitlab.com/owner/repo.git',
    'git@github.com:owner/repo.git': 'git@github.com:owner/repo.git',
  };
  for (const [input, want] of Object.entries(cases)) {
    assert.equal(normalizeRepo(input), want, input);
    assert.ok(REPO_RE.test(normalizeRepo(input)), input);
  }
});

test('tarStream produces the same archive as tarFile and checks the size', async () => {
  const { tarFile, tarStream } = await import('../src/files.js');
  const data = Buffer.from('x'.repeat(1300));
  const collect = async (gen) => { const out = []; for await (const c of gen) out.push(c); return Buffer.concat(out); };
  const fixed = tarFile(['a', 'b.bin'], data, {});
  const streamed = await collect(tarStream(['a', 'b.bin'], [data.subarray(0, 700), data.subarray(700)], data.length));
  // mtime may differ by a second between the two calls; compare everything else.
  const strip = b => { const c = Buffer.from(b); for (const off of [0, 512]) { c.fill(0, off + 136, off + 156); } return c; };
  assert.deepEqual(strip(streamed), strip(fixed));
  await assert.rejects(collect(tarStream(['f'], [data], 10)), /larger than/);
  await assert.rejects(collect(tarStream(['f'], [data], 5000)), /ended after/);
});

test('terminal page gets the clipboard script', async () => {
  const { injectClipboard, CLIPBOARD_SCRIPT } = await import('../src/terminal-page.js');
  const html = injectClipboard('<html><body><div id="terminal-container"></div></body></html>');
  assert.match(html, /registerOscHandler\(52,[\s\S]*<\/script><\/body><\/html>$/);
  new Function(CLIPBOARD_SCRIPT.replace(/^<script>|<\/script>$/g, '')); // valid JavaScript
  assert.ok(injectClipboard('<p>no body').endsWith('</script>'));
});

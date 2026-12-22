// Read-only git "smart HTTP" for session workspaces, so a laptop on the tailnet can `git fetch` a session's
// commits and push them with its own credentials. The session never needs a token that can push workflows.
//
// git's own CGI program (git-http-backend) runs inside the session container as the claude user, so the
// manager needs no access to the workspace volume and implements no git protocol itself. Only fetches
// (git-upload-pack) are let through; pushes into the session (git-receive-pack) and the old "dumb" protocol
// are refused here, before anything runs.
import { PassThrough } from 'node:stream';
import { SessionError, names } from './sessions.js';

const BACKEND = '/usr/lib/git-core/git-http-backend';

/**
 * Parses a /git/... path. Returns null if it is not a git URL, { error } if it is one we refuse, or
 * { session, folder, rest } for a fetch request ("info/refs" or "git-upload-pack").
 */
export function parseGitPath(pathname, method, query) {
  const m = pathname.match(/^\/git\/([a-z0-9-]+)\/([\w.-]+)\/(.+)$/);
  if (!m) return pathname.startsWith('/git/') ? { status: 404, error: 'use /git/<session>/<folder>' } : null;
  const [, session] = m;
  let [, , folder, rest] = m;
  if (folder.endsWith('.git') && folder.length > 4) folder = folder.slice(0, -4);
  if (folder === '.' || folder === '..') return { status: 404, error: 'not a repository' };
  const service = new URLSearchParams(query).get('service');
  if (rest === 'git-receive-pack' || service === 'git-receive-pack') {
    return { status: 403, error: 'claude-lab git access is read-only: fetch from the session, push from your own clone' };
  }
  if (rest === 'info/refs' && ['GET', 'HEAD'].includes(method) && service === 'git-upload-pack') return { session, folder, rest };
  if (rest === 'git-upload-pack' && method === 'POST') return { session, folder, rest };
  return { status: 404, error: 'only the git smart HTTP fetch protocol is served (git-upload-pack)' };
}

/** Splits CGI output into its header block and the start of the body. Returns null until the blank line arrives. */
export function splitCgiHeaders(buf) {
  let i = buf.indexOf('\r\n\r\n'), skip = 4;
  const j = buf.indexOf('\n\n');
  if (j >= 0 && (i < 0 || j < i)) { i = j; skip = 2; }
  if (i < 0) return null;
  let status = 200; const headers = {};
  for (const line of buf.subarray(0, i).toString('latin1').split(/\r?\n/)) {
    const k = line.indexOf(':'); if (k <= 0) continue;
    const name = line.slice(0, k).trim(), value = line.slice(k + 1).trim();
    if (name.toLowerCase() === 'status') status = parseInt(value, 10) || 500;
    else headers[name] = value;
  }
  return { status, headers, body: buf.subarray(i + skip) };
}

/**
 * Runs git-http-backend in the session container for one request and streams its answer into `res`.
 * @param docker dockerode instance
 * @param container session container name
 * @param body request body (Buffer, possibly gzip-compressed as the client sent it)
 */
export async function serveGit(docker, container, { folder, rest, req, query, body }, res) {
  const env = [
    'HOME=/home/claude', // the entrypoint's global config marks every directory safe
    'GIT_PROJECT_ROOT=/workspace',
    'GIT_HTTP_EXPORT_ALL=1',
    `PATH_INFO=/${folder}/${rest}`,
    `REQUEST_METHOD=${req.method}`,
    `QUERY_STRING=${query}`,
    `CONTENT_TYPE=${req.headers['content-type'] || ''}`,
    `CONTENT_LENGTH=${body.length}`,
  ];
  if (req.headers['content-encoding']) env.push(`HTTP_CONTENT_ENCODING=${req.headers['content-encoding']}`);
  if (req.headers['git-protocol']) env.push(`GIT_PROTOCOL=${req.headers['git-protocol']}`);
  const exec = await docker.getContainer(container).exec({
    Cmd: [BACKEND], Env: env, User: 'claude', AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false,
  });
  const stream = await exec.start({ hijack: true, stdin: true });
  const out = new PassThrough(), err = new PassThrough();
  let stderr = '';
  err.on('data', d => { stderr += d; });
  docker.modem.demuxStream(stream, out, err);
  stream.on('end', () => { out.end(); err.end(); });
  stream.end(body); // writes the request and closes stdin

  await new Promise((resolve, reject) => {
    let head = Buffer.alloc(0), started = false;
    const fail = e => { if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end(`git backend failed: ${e.message}\n`); } else res.destroy(e); reject(e); };
    out.on('data', d => {
      if (started) { if (!res.write(d)) { out.pause(); res.once('drain', () => out.resume()); } return; }
      head = Buffer.concat([head, d]);
      const h = splitCgiHeaders(head);
      if (!h) { if (head.length > 65536) fail(new Error('no CGI header')); return; }
      started = true;
      res.writeHead(h.status, { ...h.headers, 'Cache-Control': 'no-cache' });
      if (h.body.length) res.write(h.body);
    });
    out.on('end', () => {
      if (!started) return fail(new Error((stderr || 'no output').trim().slice(-500)));
      res.end(); resolve();
    });
    stream.on('error', fail);
  });
  if (stderr.trim()) console.log(`[git] ${container} ${folder}: ${stderr.trim().slice(-500)}`);
}

/** Lists the git repositories directly under /workspace: [{ folder, branch, head }]. */
export async function listRepos(sessions, name) {
  const s = sessions.store.get(name);
  if (!s) throw new SessionError(`no session "${name}"`, 404);
  if (s.container !== 'running') throw new SessionError('session is not running; start it first', 409);
  const script = 'for d in /workspace/*/; do [ -e "$d.git" ] || continue; f="${d%/}"; f="${f##*/}"; '
    + 'printf "%s\\t%s\\t%s\\n" "$f" "$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null)" "$(git -C "$d" log -1 --format="%h %s" 2>/dev/null)"; done';
  const r = await sessions._exec(names(name).session, ['bash', '-c', script]);
  return r.stdout.split('\n').filter(Boolean).map(l => { const [folder, branch, head] = l.split('\t'); return { folder, branch, head }; })
    .filter(x => /^[\w.-]+$/.test(x.folder));
}

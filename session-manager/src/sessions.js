// Docker orchestration for claude-lab sessions.
// A session "x" is: network cl-x-net, volumes cl-x-ws / cl-x-state / cl-x-docker,
// container cl-x-dind (optional, privileged Docker engine) and container cl-x (Claude Code).
import crypto from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import { NAME_RE, parseMemory, readSecret } from './templates.js';
import { tarFile, tarStream, workspaceSegments } from './files.js';

const LABEL = 'io.claude-lab';
export const REPO_RE = /^([\w.-]+\/[\w.-]+|https:\/\/[\w.@:/-]+|git@[\w.-]+:[\w./-]+)$/;
export const BRANCH_RE = /^[\w][\w./-]*$/;

/**
 * Cleans up a pasted repository reference: trims whitespace and trailing slashes, and turns
 * "github.com/o/r" or a browser URL such as "https://github.com/o/r/tree/main" into "o/r".
 */
export function normalizeRepo(input) {
  let r = String(input ?? '').trim().replace(/\/+$/, '');
  const gh = r.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob|pull|issues)(?:\/.*)?)?$/i);
  if (gh) r = `${gh[1]}/${gh[2]}`;
  return r;
}
export const SEND_KEYS = new Set(['Escape', 'Enter', 'C-c', 'Up', 'Down', 'Left', 'Right', 'Tab', 'BTab', 'y', 'n', '1', '2', '3', '4']);

export class SessionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export const names = n => ({
  session: `cl-${n}`,
  dind: `cl-${n}-dind`,
  network: `cl-${n}-net`,
  ws: `cl-${n}-ws`,
  state: `cl-${n}-state`,
  docker: `cl-${n}-docker`,
  // Internal network shared only by the session and its attached services (services.yaml).
  svcNet: `cl-${n}-svc`,
  service: id => `cl-${n}-svc-${id}`,
});

export class SessionManager {
  /** @param {{docker: import('dockerode'), store: import('./store.js').Store, config: object, getTemplates: () => Map}} deps */
  constructor({ docker, store, config, getTemplates }) {
    this.docker = docker;
    this.store = store;
    this.config = config;
    this.getTemplates = getTemplates;
    this.busy = new Set();
  }

  // ---------- queries ----------

  async runningCount() {
    const cs = await this.docker.listContainers({ filters: { label: [`${LABEL}.role=session`], status: ['running'] } });
    return cs.length;
  }

  async capture(name, lines = 60) {
    this._require(name);
    const r = await this._exec(names(name).session, ['tmux', 'capture-pane', '-p', '-J', '-t', 'claude', '-S', `-${lines}`]);
    return r.stdout.replace(/\s+$/, '');
  }

  // ---------- lifecycle ----------

  async create({ template: templateId, name, prompt, repo, branch }) {
    const t = this.getTemplates().get(templateId);
    if (!t) throw new SessionError(`unknown template "${templateId}"`, 404);
    name = (name || `${t.namePrefix}-${crypto.randomBytes(2).toString('hex')}`).toLowerCase();
    if (!NAME_RE.test(name)) throw new SessionError('name must be 1-30 chars of a-z, 0-9 and -');
    if (this.store.has(name)) throw new SessionError(`session "${name}" already exists`, 409);
    if (repo && !REPO_RE.test(repo)) throw new SessionError('repo must be owner/name or a git URL');
    if (branch && !BRANCH_RE.test(branch)) throw new SessionError('invalid branch name');
    if (prompt !== undefined && typeof prompt !== 'string') throw new SessionError('prompt must be a string');
    if (await this.runningCount() >= this.config.maxRunningSessions) {
      throw new SessionError(`limit of ${this.config.maxRunningSessions} running sessions reached; stop one first`, 429);
    }

    const env = this._sessionEnv(name, t, { prompt, repo, branch });
    const n = names(name);
    const labels = { [`${LABEL}.session`]: name, [`${LABEL}.template`]: t.id };
    this.busy.add(name);
    this.store.upsert(name, {
      template: t.id, repo: repo || t.repo, profile: t.profile, docker: t.docker, notify: t.notify,
      status: 'starting', container: 'creating', needsAttention: false, hookToken: env.hookToken,
      lastMessage: '', lastPrompt: prompt || t.prompt || '', branch: '', prs: [],
    });

    try {
      await this.docker.createNetwork({ Name: n.network, Driver: 'bridge', Labels: { ...labels, [`${LABEL}.role`]: 'network' } });
      await this._connectManager(n.network);
      for (const v of [n.ws, n.state].concat(t.docker ? [n.docker] : [])) {
        await this.docker.createVolume({ Name: v, Labels: { ...labels, [`${LABEL}.role`]: 'volume' } });
      }

      if (t.docker) {
        const dind = await this.docker.createContainer({
          name: n.dind,
          Image: this.config.dindImage,
          Hostname: 'docker',
          Labels: { ...labels, [`${LABEL}.role`]: 'dind' },
          HostConfig: {
            Privileged: true,
            Init: true,
            RestartPolicy: { Name: 'unless-stopped' },
            NanoCpus: Math.round(t.dindResources.cpus * 1e9),
            Memory: parseMemory(t.dindResources.memory),
            Mounts: [
              { Type: 'volume', Source: n.ws, Target: '/workspace' },
              { Type: 'volume', Source: n.docker, Target: '/var/lib/docker' },
            ],
          },
          NetworkingConfig: { EndpointsConfig: { [n.network]: { Aliases: ['docker'] } } },
        });
        await dind.start();
      }

      const session = await this.docker.createContainer({
        name: n.session,
        Image: this.config.sessionImage,
        Hostname: name,
        Labels: { ...labels, [`${LABEL}.role`]: 'session' },
        Env: Object.entries(env.vars).map(([k, v]) => `${k}=${v}`),
        HostConfig: {
          Init: true,
          CapAdd: ['NET_ADMIN', 'NET_RAW'],
          RestartPolicy: { Name: 'unless-stopped' },
          NanoCpus: Math.round(t.resources.cpus * 1e9),
          Memory: parseMemory(t.resources.memory),
          PidsLimit: 8192,
          ExtraHosts: Object.entries(t.lanHosts).map(([h, v]) => `${h}:${String(v).split(':')[0]}`),
          Mounts: [
            { Type: 'volume', Source: n.ws, Target: '/workspace' },
            { Type: 'volume', Source: n.state, Target: '/home/claude/.claude-state' },
          ],
        },
        NetworkingConfig: { EndpointsConfig: { [n.network]: { Aliases: ['claude'] } } },
      });
      // Template services: join the services network before the first start, so the session firewall
      // (computed at start-up) already allows it. The service containers are added afterwards.
      if (t.services.length) {
        await this.ensureServiceNetwork(name);
        await this.docker.getNetwork(n.svcNet).connect({ Container: n.session, EndpointConfig: { Aliases: ['claude'] } });
      }
      await session.start();
      this.store.upsert(name, { container: 'running' });
      return this.store.get(name);
    } catch (e) {
      this.store.upsert(name, { status: 'error', container: 'error', error: e.message });
      throw new SessionError(`failed to create session: ${e.message}`, 500);
    } finally {
      this.busy.delete(name);
    }
  }

  async start(name) {
    this._require(name);
    if (await this.runningCount() >= this.config.maxRunningSessions) {
      throw new SessionError(`limit of ${this.config.maxRunningSessions} running sessions reached; stop one first`, 429);
    }
    const n = names(name);
    await this._connectManager(n.network);
    await this._connectManager(n.svcNet).catch(() => {});
    await this._startIfExists(n.dind);
    for (const c of await this._serviceContainers(name)) await this._startIfExists(c.Id);
    await this.docker.getContainer(n.session).start().catch(e => { if (e.statusCode !== 304) throw e; });
    return this.store.upsert(name, { container: 'running', status: 'starting', needsAttention: false });
  }

  async stop(name) {
    this._require(name);
    const n = names(name);
    await this.docker.getContainer(n.session).stop({ t: 10 }).catch(e => { if (![304, 404].includes(e.statusCode)) throw e; });
    await this.docker.getContainer(n.dind).stop({ t: 10 }).catch(e => { if (![304, 404].includes(e.statusCode)) throw e; });
    for (const c of await this._serviceContainers(name)) {
      await this.docker.getContainer(c.Id).stop({ t: 10 }).catch(e => { if (![304, 404].includes(e.statusCode)) throw e; });
    }
    return this.store.upsert(name, { container: 'exited', status: 'stopped', needsAttention: false, workingSince: null });
  }

  async restart(name) {
    await this.stop(name);
    return this.start(name);
  }

  async remove(name, { keepVolumes = false } = {}) {
    const n = names(name);
    this.busy.add(name);
    try {
      for (const c of [n.session, n.dind]) {
        await this.docker.getContainer(c).remove({ force: true, v: false }).catch(e => { if (e.statusCode !== 404) throw e; });
      }
      for (const c of await this._serviceContainers(name)) {
        await this.docker.getContainer(c.Id).remove({ force: true, v: true }).catch(e => { if (e.statusCode !== 404) throw e; });
      }
      for (const netName of [n.network, n.svcNet]) {
        const net = this.docker.getNetwork(netName);
        await net.disconnect({ Container: this.config.managerContainer, Force: true }).catch(() => {});
        await net.remove().catch(e => { if (e.statusCode !== 404) throw e; });
      }
      if (!keepVolumes) {
        for (const v of [n.ws, n.state, n.docker]) {
          await this.docker.getVolume(v).remove().catch(e => { if (e.statusCode !== 404) throw e; });
        }
      }
      this.store.remove(name);
    } finally {
      this.busy.delete(name);
    }
  }

  // ---------- interaction ----------

  /** Types text into Claude's prompt (bracketed paste, then Enter). */
  async prompt(name, text) {
    this._require(name);
    if (!text || !String(text).trim()) throw new SessionError('text is required');
    const script = 'printf %s "$CL_TEXT" | tmux load-buffer -b clp - && tmux paste-buffer -p -d -b clp -t claude && sleep 0.3 && tmux send-keys -t claude Enter';
    const r = await this._exec(names(name).session, ['sh', '-c', script], { env: [`CL_TEXT=${text}`] });
    if (r.exitCode !== 0) throw new SessionError(`could not send prompt: ${r.stderr || r.stdout}`, 500);
    this.store.upsert(name, { lastPrompt: String(text).slice(0, 1000), needsAttention: false });
  }

  async sendKeys(name, keys) {
    this._require(name);
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) if (!SEND_KEYS.has(k)) throw new SessionError(`key "${k}" is not allowed`);
    const r = await this._exec(names(name).session, ['tmux', 'send-keys', '-t', 'claude', ...list]);
    if (r.exitCode !== 0) throw new SessionError(`could not send keys: ${r.stderr}`, 500);
  }

  // ---------- files and repositories ----------

  /** Writes `data` to /workspace/<relPath> (owned by the claude user). Works on stopped sessions too. */
  async upload(name, relPath, data) {
    this._require(name);
    let segs;
    try { segs = workspaceSegments(relPath); } catch (e) { throw new SessionError(e.message); }
    await this.docker.getContainer(names(name).session).putArchive(tarFile(segs, data), { path: '/workspace' });
    return { path: `/workspace/${segs.join('/')}`, size: data.length };
  }

  /** Streams `size` bytes from `source` to /workspace/<relPath> without buffering the whole file. */
  async uploadStream(name, relPath, source, size) {
    this._require(name);
    let segs;
    try { segs = workspaceSegments(relPath); } catch (e) { throw new SessionError(e.message); }
    const tar = Readable.from(tarStream(segs, source, size));
    try {
      await this.docker.getContainer(names(name).session).putArchive(tar, { path: '/workspace' });
    } catch (e) {
      throw new SessionError(`upload failed: ${e.message}`, e.statusCode === 404 ? 404 : 500);
    }
    return { path: `/workspace/${segs.join('/')}`, size };
  }

  /**
   * Clones a repository into /workspace/<dir>, or fast-forwards it if it is already there.
   * Uses the session's own GitHub token (gh credential helper set up by the entrypoint).
   */
  async pullRepo(name, { repo, branch, dir } = {}) {
    repo = normalizeRepo(repo); branch = String(branch ?? '').trim(); dir = String(dir ?? '').trim();
    const s = this.store.get(name);
    if (!s) throw new SessionError(`no session "${name}"`, 404);
    if (s.container !== 'running') throw new SessionError('session is not running; start it first', 409);
    if (!repo || !REPO_RE.test(repo)) throw new SessionError('repo must be owner/name or a git URL');
    if (branch && !BRANCH_RE.test(branch)) throw new SessionError('invalid branch name');
    const url = /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}.git` : repo;
    const defaultDir = repo.replace(/\.git$/, '').split(/[/:]/).pop();
    let segs;
    try { segs = workspaceSegments(dir || defaultDir); } catch (e) { throw new SessionError(e.message); }
    const target = `/workspace/${segs.join('/')}`;
    const script = [
      'set -e',
      'if [ -d "$T/.git" ]; then',
      '  echo "updating $T"',
      '  git -C "$T" fetch --prune origin',
      '  if [ -n "$B" ]; then git -C "$T" checkout "$B"; fi',
      '  git -C "$T" pull --ff-only',
      'elif [ -e "$T" ] && [ -n "$(ls -A "$T" 2>/dev/null)" ]; then',
      '  echo "$T exists and is not a git repository" >&2; exit 3',
      'else',
      '  mkdir -p "$(dirname "$T")"',
      '  if [ -n "$B" ]; then git clone --branch "$B" "$U" "$T"; else git clone "$U" "$T"; fi',
      'fi',
      'echo "HEAD $(git -C "$T" rev-parse --abbrev-ref HEAD) $(git -C "$T" log -1 --format="%h %s")"',
    ].join('\n');
    const r = await this._exec(names(name).session, ['bash', '-c', script], {
      env: [`T=${target}`, `U=${url}`, `B=${branch || ''}`, 'GIT_TERMINAL_PROMPT=0'],
    });
    const output = (r.stdout + r.stderr).trim().slice(-4000);
    if (r.exitCode !== 0) {
      const hint = /could not read Username|Repository not found|Authentication failed/i.test(output)
        ? 'the repository does not exist, or this session\'s GitHub token cannot access it. ' : '';
      throw new SessionError(`git failed (exit ${r.exitCode}): ${hint}${output}`, 422);
    }
    return { path: target, output };
  }

  // ---------- reconciliation with Docker ----------

  async reconcile() {
    const cs = await this.docker.listContainers({ all: true, filters: { label: [`${LABEL}.role=session`] } });
    const seen = new Set();
    for (const c of cs) {
      const name = c.Labels[`${LABEL}.session`];
      if (!name || this.busy.has(name)) continue;
      seen.add(name);
      const s = this.store.get(name);
      const running = c.State === 'running';
      const patch = { container: c.State, template: c.Labels[`${LABEL}.template`] };
      if (!running && s?.status !== 'stopped') Object.assign(patch, { status: 'stopped', needsAttention: false });
      if (running && (!s || s.status === 'stopped')) patch.status = 'starting';
      if (!s?.hookToken) patch.hookToken = await this._recoverHookToken(c.Id);
      this.store.upsert(name, patch);
      if (running) {
        await this._connectManager(names(name).network).catch(() => {});
        if (s?.services?.length) await this._connectManager(names(name).svcNet).catch(() => {});
      }
    }
    for (const s of this.store.list()) {
      if (!seen.has(s.name) && !this.busy.has(s.name)) this.store.remove(s.name);
    }
  }

  // ---------- helpers ----------

  _require(name) {
    if (!this.store.has(name)) throw new SessionError(`no session "${name}"`, 404);
  }

  _sessionEnv(name, t, { prompt, repo, branch }) {
    const sd = this.config.secretsDir;
    const hookToken = crypto.randomBytes(24).toString('base64url');
    const vars = {
      CL_SESSION: name,
      CL_PROFILE: t.profile,
      CL_REPO: repo || t.repo,
      CL_BRANCH: branch || t.branch,
      CL_SUDO: t.sudo ? '1' : '0',
      CL_MODEL: t.model,
      CL_REMOTE_CONTROL: t.remoteControl ? '1' : '0',
      CL_INITIAL_PROMPT: prompt || t.prompt,
      CL_EXTRA_INSTRUCTIONS: t.instructions,
      CL_CONTEXT: t.context,
      CL_REPOS: t.repos.map(r => [r.repo, r.branch, r.folder].join('|')).join('\n'),
      CL_ALLOW_DOMAINS: t.allowDomains.join(' '),
      // Empty: the session uses the GitHub token owner's noreply address (see the entrypoint).
      CL_GIT_NAME: t.git.name || '',
      CL_GIT_EMAIL: t.git.email || '',
      CL_MANAGER_URL: 'http://session-manager:8080',
      CL_HOOK_TOKEN: hookToken,
    };
    if (!t.docker) vars.DOCKER_HOST = '';
    vars.CL_LAN_ALLOW = Object.values(t.lanHosts).join(' ');
    Object.assign(vars, Object.fromEntries(Object.entries(t.env).map(([k, v]) => [k, String(v)])));
    for (const [k, file] of Object.entries(t.secretEnv)) {
      const v = readSecret(sd, file);
      if (!v) throw new SessionError(`missing secrets/${file} (needed for ${k})`, 500);
      vars[k] = v;
    }

    const oauth = readSecret(sd, 'claude/oauth_token');
    const apiKey = readSecret(sd, 'claude/api_key');
    if (oauth) vars.CLAUDE_CODE_OAUTH_TOKEN = oauth;
    else if (apiKey) vars.ANTHROPIC_API_KEY = apiKey;
    else throw new SessionError('no Claude credentials: put a token in secrets/claude/oauth_token (claude setup-token) or secrets/claude/api_key', 500);

    // GitHub tokens: GH_TOKEN is the "*" token; with per-repo tokens, each distinct secret goes into
    // CL_GH_TOKEN_<i> and CL_GH_TOKENS maps patterns to those variables (read by cl-gh-token in the session).
    const ghTokens = t.githubTokens || (t.githubToken ? { '*': t.githubToken } : {});
    const ghVar = {}; const map = [];
    for (const [pat, secret] of Object.entries(ghTokens)) {
      if (!ghVar[secret]) {
        const v = readSecret(sd, `github/${secret}.token`);
        if (!v) throw new SessionError(`missing secrets/github/${secret}.token`, 500);
        ghVar[secret] = `CL_GH_TOKEN_${Object.keys(ghVar).length}`;
        vars[ghVar[secret]] = v;
      }
      map.push(`${pat}=${ghVar[secret]}`);
      if (pat === '*') vars.GH_TOKEN = vars[ghVar[secret]];
    }
    if (map.some(m => !m.startsWith('*='))) vars.CL_GH_TOKENS = map.join(' ');
    else for (const k of Object.values(ghVar)) delete vars[k];
    for (const k of Object.keys(vars)) if (vars[k] === undefined || vars[k] === null) vars[k] = '';
    return { vars, hookToken };
  }

  async _connectManager(network) {
    try {
      await this.docker.getNetwork(network).connect({ Container: this.config.managerContainer, EndpointConfig: { Aliases: ['session-manager'] } });
    } catch (e) {
      // 403 "already exists in network" is fine.
      if (!(e.statusCode === 403 || /already exists/i.test(e.message || ''))) throw e;
    }
  }

  /** Creates the session's internal services network if needed and returns its subnet. */
  async ensureServiceNetwork(name) {
    const n = names(name);
    try {
      await this.docker.createNetwork({
        Name: n.svcNet, Driver: 'bridge', Internal: true,
        Labels: { [`${LABEL}.session`]: name, [`${LABEL}.role`]: 'service-network' },
      });
    } catch (e) {
      if (e.statusCode !== 409 && !/already exists/i.test(e.message || '')) throw e;
    }
    await this._connectManager(n.svcNet);
    const info = await this.docker.getNetwork(n.svcNet).inspect();
    return info.IPAM?.Config?.[0]?.Subnet;
  }

  async _serviceContainers(name) {
    return this.docker.listContainers({ all: true, filters: { label: [`${LABEL}.session=${name}`, `${LABEL}.role=service`] } });
  }

  async _startIfExists(container) {
    await this.docker.getContainer(container).start().catch(e => { if (![304, 404].includes(e.statusCode)) throw e; });
  }

  async _recoverHookToken(id) {
    const info = await this.docker.getContainer(id).inspect();
    const kv = (info.Config.Env || []).find(e => e.startsWith('CL_HOOK_TOKEN='));
    return kv ? kv.slice('CL_HOOK_TOKEN='.length) : null;
  }

  async _exec(container, cmd, { env = [], user = 'claude' } = {}) {
    const exec = await this.docker.getContainer(container).exec({
      Cmd: cmd, Env: env, User: user, AttachStdout: true, AttachStderr: true,
    });
    const stream = await exec.start({ hijack: true, stdin: false });
    const out = new PassThrough(), err = new PassThrough();
    let stdout = '', stderr = '';
    out.on('data', d => { stdout += d; });
    err.on('data', d => { stderr += d; });
    this.docker.modem.demuxStream(stream, out, err);
    await new Promise((resolve, reject) => { stream.on('end', resolve); stream.on('error', reject); });
    const { ExitCode } = await exec.inspect();
    return { exitCode: ExitCode, stdout, stderr };
  }
}

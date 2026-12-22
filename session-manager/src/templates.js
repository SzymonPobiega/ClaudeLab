// Session templates: one YAML file per template in TEMPLATES_DIR (sessions/*.yaml in the repo).
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const MEMORY_RE = /^\d+(\.\d+)?[kmg]$/i;
export const SERVICE_RE = /^[a-z][a-z0-9-]{0,20}$/;

export class TemplateError extends Error {}

export function normalizeTemplate(id, raw, defaults) {
  if (!raw || typeof raw !== 'object') throw new TemplateError(`${id}: template must be a YAML mapping`);
  const t = {
    id,
    description: raw.description || '',
    repo: raw.repo || '',
    branch: raw.branch || '',
    githubToken: raw.github_token ?? null,
    profile: raw.profile || 'open',
    docker: raw.docker ?? true,
    sudo: raw.sudo ?? false,
    model: raw.model || '',
    remoteControl: raw.remote_control ?? true,
    // false: no phone notifications for sessions of this template (the events and entities still exist, e.g. for HA scripts that talk to the session).
    notify: raw.notify ?? true,
    prompt: raw.prompt || '',
    instructions: raw.instructions || '',
    // Free text for Claude: where things are, conventions, ... (added to the system prompt with instructions).
    context: raw.context || '',
    // Extra repositories cloned into /workspace/<folder> when the session is created.
    repos: raw.repos ?? [],
    allowDomains: raw.allow_domains || [],
    services: raw.services || [],
    // Extra environment: plain values, and values read from files in secrets/ at session creation.
    env: raw.env || {},
    secretEnv: raw.secret_env || {},
    // LAN exceptions: { hostname: "ip:port" }; the hostname is added to /etc/hosts, ip:port is allowed (TCP).
    lanHosts: raw.lan_hosts || {},
    git: { name: raw.git?.name || '', email: raw.git?.email || '' },
    namePrefix: raw.name_prefix || id,
    resources: {
      cpus: Number(raw.resources?.cpus ?? defaults.cpus),
      memory: String(raw.resources?.memory ?? defaults.memory),
    },
    dindResources: {
      cpus: Number(raw.dind_resources?.cpus ?? defaults.dindCpus),
      memory: String(raw.dind_resources?.memory ?? defaults.dindMemory),
    },
  };
  if (!['open', 'locked'].includes(t.profile)) throw new TemplateError(`${id}: profile must be "open" or "locked"`);
  if (t.repo && !/^([\w.-]+\/[\w.-]+|https:\/\/\S+|git@\S+)$/.test(t.repo)) throw new TemplateError(`${id}: repo must be owner/name or a git URL`);
  if (t.githubToken !== null && !/^[\w.-]+$/.test(String(t.githubToken))) throw new TemplateError(`${id}: github_token must be a secret name`);
  // Several tokens: { "Owner/repo": name, "Owner/*": name, "*": name }; github_token is shorthand for "*".
  const gt = raw.github_tokens ?? {};
  if (!gt || typeof gt !== 'object' || Array.isArray(gt)) throw new TemplateError(`${id}: github_tokens must be a mapping`);
  t.githubTokens = { ...gt };
  if (t.githubToken !== null && !('*' in t.githubTokens)) t.githubTokens['*'] = t.githubToken;
  for (const [pat, name] of Object.entries(t.githubTokens)) {
    if (!/^(\*|[\w.-]+\/\*|[\w.-]+\/[\w.-]+)$/.test(pat)) throw new TemplateError(`${id}: github_tokens key "${pat}" must be owner/repo, owner/* or *`);
    if (!/^[\w.-]+$/.test(String(name))) throw new TemplateError(`${id}: github_tokens["${pat}"] must be a secret name`);
  }
  t.githubToken = t.githubTokens['*'] ?? null;
  if (!Array.isArray(t.repos)) throw new TemplateError(`${id}: repos must be a list`);
  t.repos = t.repos.map(r => {
    const e = typeof r === 'string' ? { repo: r } : (r && typeof r === 'object' ? r : {});
    const repo = String(e.repo || '').trim();
    if (!/^([\w.-]+\/[\w.-]+|https:\/\/\S+|git@\S+)$/.test(repo)) throw new TemplateError(`${id}: repos entry "${repo || JSON.stringify(r)}" must be owner/name or a git URL`);
    const branch = String(e.branch || '');
    if (branch && !/^[\w][\w./-]*$/.test(branch)) throw new TemplateError(`${id}: repos entry ${repo}: invalid branch`);
    const folder = String(e.folder || repo.replace(/\.git$/, '').split(/[/:]/).pop());
    if (!/^[\w.-]+$/.test(folder) || /^\.+$/.test(folder)) throw new TemplateError(`${id}: repos entry ${repo}: folder must be a single folder name`);
    return { repo, branch, folder };
  });
  const folders = t.repos.map(r => r.folder);
  const dup = folders.find((f, i) => folders.indexOf(f) !== i);
  if (dup) throw new TemplateError(`${id}: two repos use the folder "${dup}"`);
  if (typeof t.context !== 'string' || typeof t.instructions !== 'string') throw new TemplateError(`${id}: instructions and context must be text`);
  for (const [k, r] of [['resources', t.resources], ['dind_resources', t.dindResources]]) {
    if (!(r.cpus > 0)) throw new TemplateError(`${id}: ${k}.cpus must be > 0`);
    if (!MEMORY_RE.test(r.memory)) throw new TemplateError(`${id}: ${k}.memory must look like 8g or 512m`);
  }
  if (!Array.isArray(t.allowDomains)) throw new TemplateError(`${id}: allow_domains must be a list`);
  if (!Array.isArray(t.services) || t.services.some(x => !SERVICE_RE.test(String(x)))) {
    throw new TemplateError(`${id}: services must be a list of services.yaml ids`);
  }
  const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
  for (const [k, field] of [[t.env, 'env'], [t.secretEnv, 'secret_env'], [t.lanHosts, 'lan_hosts']]) {
    if (!k || typeof k !== 'object' || Array.isArray(k)) throw new TemplateError(`${id}: ${field} must be a mapping`);
  }
  for (const k of [...Object.keys(t.env), ...Object.keys(t.secretEnv)]) {
    if (!ENV_KEY.test(k) || /^(CL_|CLAUDE_|GH_TOKEN$|ANTHROPIC_|DOCKER_HOST$)/.test(k)) throw new TemplateError(`${id}: environment variable "${k}" is not allowed`);
  }
  for (const v of Object.values(t.secretEnv)) {
    if (typeof v !== 'string' || !/^[\w.-]+(\/[\w.-]+)*$/.test(v) || v.includes('..')) throw new TemplateError(`${id}: secret_env values must be paths inside secrets/`);
  }
  for (const [h, v] of Object.entries(t.lanHosts)) {
    if (!/^[a-z0-9.-]+$/i.test(h) || !/^(\d{1,3}\.){3}\d{1,3}:\d{1,5}$/.test(String(v))) throw new TemplateError(`${id}: lan_hosts entries must look like "name: 192.168.1.10:8123"`);
  }
  return t;
}

const MERGED_MAPS = ['github_tokens', 'env', 'secret_env', 'lan_hosts', 'git', 'resources', 'dind_resources'];
const JOINED_TEXT = ['instructions', 'context'];

/**
 * Resolves "extends: <template>" (a chain of them, too). The child's settings win; mappings (github_tokens, env,
 * secret_env, lan_hosts, git, resources) are merged; instructions and context are joined, the parent's first, so a
 * child cannot drop the rules of a locked-down parent. name_prefix is not inherited.
 */
export function resolveExtends(id, raws, seen = []) {
  const raw = raws.get(id);
  if (!raw || typeof raw !== 'object') throw new TemplateError(`${seen.length ? seen[seen.length - 1] : id}: extends unknown template "${id}"`);
  if (!raw.extends) return raw;
  if (seen.includes(id) || raw.extends === id) throw new TemplateError(`${id}: extends loop (${[...seen, id, raw.extends].join(' -> ')})`);
  const parent = { ...resolveExtends(String(raw.extends), raws, [...seen, id]) };
  delete parent.name_prefix;
  const out = { ...parent, ...raw };
  delete out.extends;
  for (const k of MERGED_MAPS) if (parent[k] || raw[k]) out[k] = { ...(parent[k] || {}), ...(raw[k] || {}) };
  for (const k of JOINED_TEXT) out[k] = [parent[k], raw[k]].filter(Boolean).map(s => String(s).trimEnd()).join('\n');
  return out;
}

export function loadTemplates(dir, defaults) {
  const templates = new Map();
  const errors = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f)); } catch (e) { errors.push(`cannot read ${dir}: ${e.message}`); }
  const raws = new Map();
  for (const f of files.sort()) {
    const id = f.replace(/\.ya?ml$/, '');
    try { raws.set(id, YAML.parse(fs.readFileSync(path.join(dir, f), 'utf8'))); } catch (e) { errors.push(`${id}: ${e.message}`); }
  }
  for (const id of raws.keys()) {
    try {
      templates.set(id, normalizeTemplate(id, resolveExtends(id, raws), defaults));
    } catch (e) {
      errors.push(e instanceof TemplateError ? e.message : `${id}: ${e.message}`);
    }
  }
  return { templates, errors };
}

/**
 * Service catalog (services.yaml): well-known containers that can be attached to a session.
 * @returns {{services: Map<string, object>, errors: string[]}}
 */
export function loadServices(file) {
  const services = new Map();
  const errors = [];
  let raw;
  try {
    raw = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (e) {
    if (e.code !== 'ENOENT') errors.push(`services.yaml: ${e.message}`);
    return { services, errors };
  }
  for (const [id, v] of Object.entries(raw)) {
    try {
      if (!SERVICE_RE.test(id)) throw new TemplateError('id must be lowercase letters, digits and -, starting with a letter');
      if (!v || typeof v !== 'object' || !v.image) throw new TemplateError('image is required');
      if (v.command && !Array.isArray(v.command)) throw new TemplateError('command must be a list');
      const svc = {
        id,
        image: String(v.image),
        description: String(v.description || '').trim(),
        env: Object.fromEntries(Object.entries(v.env || {}).map(([k, x]) => [k, String(x)])),
        command: v.command ? v.command.map(String) : null,
        ports: (v.ports || []).map(Number),
        ui: v.ui ? Number(v.ui) : null,
        memory: String(v.memory || '2g'),
        cpus: Number(v.cpus || 2),
      };
      if (!MEMORY_RE.test(svc.memory)) throw new TemplateError('memory must look like 2g or 512m');
      if (!(svc.cpus > 0)) throw new TemplateError('cpus must be > 0');
      services.set(id, svc);
    } catch (e) {
      errors.push(`services.yaml ${id}: ${e.message}`);
    }
  }
  return { services, errors };
}

export function parseMemory(m) {
  const n = Number.parseFloat(m);
  const unit = m.slice(-1).toLowerCase();
  return Math.round(n * { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[unit]);
}

export function readSecret(secretsDir, rel) {
  try {
    return fs.readFileSync(path.join(secretsDir, rel), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

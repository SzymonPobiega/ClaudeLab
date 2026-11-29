// Session templates: one YAML file per template in TEMPLATES_DIR (sessions/*.yaml in the repo).
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const MEMORY_RE = /^\d+(\.\d+)?[kmg]$/i;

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
    prompt: raw.prompt || '',
    instructions: raw.instructions || '',
    allowDomains: raw.allow_domains || [],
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
  for (const [k, r] of [['resources', t.resources], ['dind_resources', t.dindResources]]) {
    if (!(r.cpus > 0)) throw new TemplateError(`${id}: ${k}.cpus must be > 0`);
    if (!MEMORY_RE.test(r.memory)) throw new TemplateError(`${id}: ${k}.memory must look like 8g or 512m`);
  }
  if (!Array.isArray(t.allowDomains)) throw new TemplateError(`${id}: allow_domains must be a list`);
  return t;
}

export function loadTemplates(dir, defaults) {
  const templates = new Map();
  const errors = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f)); } catch (e) { errors.push(`cannot read ${dir}: ${e.message}`); }
  for (const f of files.sort()) {
    const id = f.replace(/\.ya?ml$/, '');
    try {
      const raw = YAML.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      templates.set(id, normalizeTemplate(id, raw, defaults));
    } catch (e) {
      errors.push(e instanceof TemplateError ? e.message : `${id}: ${e.message}`);
    }
  }
  return { templates, errors };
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

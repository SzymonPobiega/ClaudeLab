import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTemplates, normalizeTemplate, parseMemory, TemplateError } from '../src/templates.js';
import { authorize } from '../src/auth.js';

const defaults = { cpus: 4, memory: '8g', dindCpus: 4, dindMemory: '8g' };
const repoSessions = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'sessions');

test('repo templates all load without errors', () => {
  const { templates, errors } = loadTemplates(repoSessions, defaults);
  assert.deepEqual(errors, []);
  assert.ok(templates.has('scratch'));
  assert.ok(templates.has('private-repo'));
  assert.ok(templates.has('public-repo'));
  assert.equal(templates.get('private-repo').docker, false);
  assert.equal(templates.get('private-repo').profile, 'locked');
  assert.equal(templates.get('scratch').githubToken, null);
});

test('template defaults and validation', () => {
  const t = normalizeTemplate('x', { repo: 'a/b' }, defaults);
  assert.equal(t.profile, 'open');
  assert.equal(t.docker, true);
  assert.equal(t.remoteControl, true);
  assert.deepEqual(t.resources, { cpus: 4, memory: '8g' });
  assert.throws(() => normalizeTemplate('x', { profile: 'yolo' }, defaults), TemplateError);
  assert.throws(() => normalizeTemplate('x', { repo: 'not a repo' }, defaults), TemplateError);
  assert.throws(() => normalizeTemplate('x', { github_token: '../etc/passwd' }, defaults), TemplateError);
  assert.throws(() => normalizeTemplate('x', { resources: { memory: 'lots' } }, defaults), TemplateError);
});

test('parseMemory', () => {
  assert.equal(parseMemory('8g'), 8 * 1024 ** 3);
  assert.equal(parseMemory('512m'), 512 * 1024 ** 2);
});

const req = (headers = {}, localAddress = '172.30.0.2') => ({ headers, socket: { localAddress } });
const opts = { apiToken: 'secret', controlIps: new Set(['172.30.0.2']), trustTailscaleHeaders: true, allowedTailscaleUsers: [] };

test('authorize: token, cookie and tailscale header on the control network', () => {
  assert.equal(authorize(req({ authorization: 'Bearer secret' }), opts).ok, true);
  assert.equal(authorize(req({ cookie: 'a=1; cl_token=secret' }), opts).ok, true);
  assert.equal(authorize(req({ 'tailscale-user-login': 'me@example.com' }), opts).ok, true);
  assert.equal(authorize(req({}), opts).status, 401);
  assert.equal(authorize(req({ authorization: 'Bearer wrong' }), opts).status, 401);
});

test('authorize: requests from a session network are refused even with a token', () => {
  const r = authorize(req({ authorization: 'Bearer secret', 'tailscale-user-login': 'me@example.com' }, '::ffff:172.31.0.3'), opts);
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
});

test('authorize: tailscale allowlist', () => {
  const o = { ...opts, allowedTailscaleUsers: ['me@example.com'] };
  assert.equal(authorize(req({ 'tailscale-user-login': 'me@example.com' }), o).ok, true);
  assert.equal(authorize(req({ 'tailscale-user-login': 'other@example.com' }), o).status, 403);
});

test('github_tokens maps repositories to tokens, github_token is shorthand for "*"', () => {
  const d = { cpus: 1, memory: '1g', dindCpus: 1, dindMemory: '1g' };
  const t = normalizeTemplate('x', { github_token: 'public', github_tokens: { 'Particular/secret-repo': 'particular' } }, d);
  assert.deepEqual(t.githubTokens, { 'Particular/secret-repo': 'particular', '*': 'public' });
  assert.equal(t.githubToken, 'public');
  assert.throws(() => normalizeTemplate('x', { github_tokens: { 'Particular': 'p' } }, d), TemplateError);
  assert.throws(() => normalizeTemplate('x', { github_tokens: { '*': '../x' } }, d), TemplateError);
  assert.throws(() => normalizeTemplate('x', { github_tokens: ['p'] }, d), TemplateError);
});

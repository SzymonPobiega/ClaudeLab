import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Previews } from '../src/previews.js';
import { servicesContext } from '../src/services.js';
import { Store } from '../src/store.js';
import { loadServices, normalizeTemplate } from '../src/templates.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const defaults = { cpus: 2, memory: '4g', dindCpus: 2, dindMemory: '4g' };

test('the repo services.yaml loads without errors', () => {
  const { services, errors } = loadServices(path.join(repoRoot, 'services.yaml'));
  assert.deepEqual(errors, []);
  for (const id of ['rabbitmq', 'sqlserver', 'postgres']) assert.ok(services.has(id), id);
  assert.equal(services.get('rabbitmq').ui, 15672);
  assert.equal(services.get('sqlserver').env.ACCEPT_EULA, 'Y');
  assert.ok(services.get('sqlserver').description.includes('sqlserver,1433'));
});

test('services.yaml validation and missing file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clsvc-'));
  const f = path.join(dir, 'services.yaml');
  fs.writeFileSync(f, 'good:\n  image: redis:7\nBad_Id:\n  image: x\nnoimage:\n  description: x\nbadmem:\n  image: x\n  memory: lots\n');
  const { services, errors } = loadServices(f);
  assert.deepEqual([...services.keys()], ['good']);
  assert.equal(services.get('good').memory, '2g');
  assert.equal(errors.length, 3);
  assert.deepEqual(loadServices(path.join(dir, 'missing.yaml')), { services: new Map(), errors: [] });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('template services must be catalog-style ids', () => {
  assert.deepEqual(normalizeTemplate('t', { services: ['rabbitmq'] }, defaults).services, ['rabbitmq']);
  assert.deepEqual(normalizeTemplate('t', {}, defaults).services, []);
  assert.throws(() => normalizeTemplate('t', { services: 'rabbitmq' }, defaults));
  assert.throws(() => normalizeTemplate('t', { services: ['Bad Id'] }, defaults));
});

test('services context given to Claude', () => {
  const catalog = loadServices(path.join(repoRoot, 'services.yaml')).services;
  const md = servicesContext([{ id: 'sqlserver', image: 'mcr.microsoft.com/mssql/server:2022-latest' }], catalog);
  assert.match(md, /\*\*sqlserver\*\*/);
  assert.match(md, /host `sqlserver`/);
  assert.match(md, /Ports: 1433\./);
  assert.match(md, /storing data/);
  assert.match(servicesContext([], catalog), /No services are attached/);
});

test('previews can target an attached service', async () => {
  const store = new Store(null);
  store.upsert('a', { services: [{ id: 'rabbitmq' }] });
  const pv = new Previews({ store, config: { previewPorts: [9001, 9002], publicUrl: 'https://h.ts.net' } });
  pv.probe = async () => true;
  const p = await pv.open('a', { port: 15672, target: 'service', service: 'rabbitmq' });
  assert.equal(pv.resolve(p.slot).host, 'cl-a-svc-rabbitmq');
  assert.equal(pv.resolve(p.slot).url, 'http://cl-a-svc-rabbitmq:15672');
  await assert.rejects(pv.open('a', { port: 1433, target: 'service', service: 'sqlserver' }), /not attached/);
  const s = await pv.open('a', { port: 15672 });
  assert.notEqual(s.slot, p.slot, 'same port on the session is a different preview');
});

test('template env, secret_env and lan_hosts validation', () => {
  const t = normalizeTemplate('ha', {
    env: { HA_URL: 'http://homeassistant.local:8123' },
    secret_env: { HA_TOKEN: 'ha/token' },
    lan_hosts: { 'homeassistant.local': '192.168.68.53:8123' },
  }, defaults);
  assert.equal(t.secretEnv.HA_TOKEN, 'ha/token');
  assert.equal(t.lanHosts['homeassistant.local'], '192.168.68.53:8123');
  assert.throws(() => normalizeTemplate('x', { secret_env: { T: '../etc/passwd' } }, defaults));
  assert.throws(() => normalizeTemplate('x', { env: { GH_TOKEN: 'x' } }, defaults), /not allowed/);
  assert.throws(() => normalizeTemplate('x', { env: { CL_PROFILE: 'open' } }, defaults), /not allowed/);
  assert.throws(() => normalizeTemplate('x', { lan_hosts: { ha: '192.168.68.53' } }, defaults));
  assert.throws(() => normalizeTemplate('x', { lan_hosts: ['192.168.68.53:8123'] }, defaults));
});

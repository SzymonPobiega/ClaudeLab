import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionDiscovery, managerDiscovery, EVENT_TYPES } from '../src/mqtt.js';

const ctx = { base: 'claude-lab', publicUrl: 'https://claude-server.example.ts.net' };

test('session discovery: unique ids, topics and entity ids', () => {
  const d = sessionDiscovery({ name: 'nsb-fix', template: 'private-repo' }, ctx);
  const ids = d.map(x => x.config.unique_id);
  assert.equal(new Set(ids).size, ids.length, 'unique_ids must be unique');
  const status = d.find(x => x.key === 'status');
  assert.equal(status.component, 'sensor');
  assert.equal(status.config.state_topic, 'claude-lab/s/nsb-fix/state');
  assert.equal(status.config.default_entity_id, 'sensor.claude_lab_nsb_fix_status');
  assert.equal(status.config.device.identifiers[0], 'claude_lab_nsb_fix');
  assert.equal(status.config.device.configuration_url, 'https://claude-server.example.ts.net/s/nsb-fix/');
  const stop = d.find(x => x.key === 'stop');
  assert.equal(stop.config.command_topic, 'claude-lab/s/nsb-fix/cmd');
  assert.equal(stop.config.payload_press, 'stop');
  assert.deepEqual(d.find(x => x.key === 'event').config.event_types, EVENT_TYPES);
  for (const x of d) assert.equal(x.config.availability_topic, 'claude-lab/status');
});

test('manager discovery lists templates as select options', () => {
  const d = managerDiscovery({ ...ctx, templates: ['scratch', 'private-repo'] });
  assert.deepEqual(d.find(x => x.key === 'template').config.options, ['scratch', 'private-repo']);
  assert.equal(d.find(x => x.key === 'create_session').config.payload_press, 'create');
  assert.deepEqual(managerDiscovery({ ...ctx, templates: [] }).find(x => x.key === 'template').config.options, ['(none)']);
});

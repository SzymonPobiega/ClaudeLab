// Sets up the Home Assistant side of claude-lab:
//   1. Automation: phone notification when a session needs you (finished, waiting, failed, PR opened)
//   2. Automation: handles the notification buttons (Reply / Continue / Stop)
//   3. Dashboard "Claude" (sidebar) with session cards, controls and the manager UI
//
// Prerequisites (see ha/README.md): Mosquitto broker add-on + MQTT integration, claude-lab manager connected.
// Usage (same env vars as the scripts in the HomeAssistant folder):
//   HA_URL=http://homeassistant.local:8123 HA_TOKEN=... CLAUDE_LAB_URL=https://claude-server.<tailnet>.ts.net \
//   NOTIFY=notify.iphone_szymona node ha/setup-claude-lab.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HA_URL = process.env.HA_URL, HA_TOKEN = process.env.HA_TOKEN;
const NOTIFY = process.env.NOTIFY || 'notify.iphone_szymona';
const CLAUDE_LAB_URL = (process.env.CLAUDE_LAB_URL || '').replace(/\/$/, '');
const DELAY = Number(process.env.NOTIFY_DELAY_SECONDS || 30);
if (!HA_URL || !HA_TOKEN || !CLAUDE_LAB_URL) {
  console.error('HA_URL, HA_TOKEN and CLAUDE_LAB_URL are required'); process.exit(1);
}
const here = path.dirname(fileURLToPath(import.meta.url));

const api = async (method, p, body) => {
  const r = await fetch(`${HA_URL}${p}`, { method, headers: { Authorization: `Bearer ${HA_TOKEN}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${p}: ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
};

// Entity id slug for a session name taken from the MQTT topic (claude-lab/s/<name>/event).
const NAME = "{{ trigger.topic.split('/')[2] }}";
const SLUG = "{{ trigger.topic.split('/')[2] | replace('-', '_') }}";

// 1) Notify when a session needs attention and nobody responded within DELAY seconds.
const notify = {
  alias: 'Claude Lab – notify when a session needs me',
  description: `Phone notification when a claude-lab session finishes a turn, waits for input, fails or opens a PR. Turn/wait notifications are sent only if the session still needs attention after ${DELAY}s (so nothing fires while you are at the terminal). Installed by claude-lab/ha/setup-claude-lab.mjs.`,
  mode: 'parallel',
  max: 20,
  triggers: [{ trigger: 'mqtt', topic: 'claude-lab/s/+/event' }],
  conditions: [
    { condition: 'template', value_template: "{{ trigger.payload_json is defined and trigger.payload_json.event_type in ['turn_finished', 'needs_input', 'turn_failed', 'pr_opened'] }}" },
    // template option "notify: false": the session is driven by a script/card, no phone notifications (events and entities stay)
    { condition: 'template', value_template: "{{ state_attr('sensor.claude_lab_' ~ (trigger.topic.split('/')[2] | replace('-', '_')) ~ '_status', 'notify') != false }}" },
  ],
  actions: [
    { variables: {
        name: NAME,
        slug: SLUG,
        ev: '{{ trigger.payload_json.event_type }}',
        terminal: `${CLAUDE_LAB_URL}/s/${NAME}/`,
      } },
    { choose: [{
        conditions: [{ condition: 'template', value_template: "{{ ev == 'pr_opened' }}" }],
        sequence: [{ action: NOTIFY, data: {
          title: 'Claude {{ name }} opened a PR',
          message: '{{ trigger.payload_json.url }}',
          data: { url: '{{ trigger.payload_json.url }}', clickAction: '{{ trigger.payload_json.url }}', group: 'claude-lab' },
        } }],
      }],
      default: [
        { delay: { seconds: DELAY } },
        { condition: 'template', value_template: "{{ is_state('binary_sensor.claude_lab_' ~ slug ~ '_needs_attention', 'on') }}" },
        { action: NOTIFY, data: {
          title: "{{ {'turn_finished': 'Claude ' ~ name ~ ' is done', 'needs_input': 'Claude ' ~ name ~ ' needs input', 'turn_failed': 'Claude ' ~ name ~ ' failed'}[ev] }}",
          message: "{{ (trigger.payload_json.message or state_attr('sensor.claude_lab_' ~ slug ~ '_last_message', 'full') or 'Waiting for you') | truncate(220) }}",
          data: {
            url: '{{ terminal }}', clickAction: '{{ terminal }}',
            tag: 'claude-lab-{{ name }}', group: 'claude-lab',
            actions: [
              { action: 'CLAUDE_REPLY_{{ name }}', title: 'Reply', behavior: 'textInput', textInputButtonTitle: 'Send', textInputPlaceholder: 'Message Claude' },
              { action: 'CLAUDE_CONTINUE_{{ name }}', title: 'Continue' },
              { action: 'URI', title: 'Terminal', uri: '{{ terminal }}' },
            ],
          },
        } },
      ],
    },
  ],
};

// 2) Notification buttons -> MQTT commands for the session manager.
const actions = {
  alias: 'Claude Lab – notification actions',
  description: 'Handles Reply / Continue / Stop buttons on claude-lab notifications. Installed by claude-lab/ha/setup-claude-lab.mjs.',
  mode: 'queued',
  triggers: [{ trigger: 'event', event_type: 'mobile_app_notification_action' }],
  conditions: [{ condition: 'template', value_template: "{{ trigger.event.data.action is string and trigger.event.data.action.startswith('CLAUDE_') }}" }],
  actions: [
    { variables: {
        act: "{{ trigger.event.data.action.split('_')[1] }}",
        name: "{{ trigger.event.data.action.split('_', 2)[2] }}",
      } },
    { choose: [
      { conditions: [{ condition: 'template', value_template: "{{ act == 'REPLY' and (trigger.event.data.reply_text | default('')) | length > 0 }}" }],
        sequence: [{ action: 'mqtt.publish', data: { topic: 'claude-lab/s/{{ name }}/prompt', payload: '{{ trigger.event.data.reply_text }}' } }] },
      { conditions: [{ condition: 'template', value_template: "{{ act == 'CONTINUE' }}" }],
        sequence: [{ action: 'mqtt.publish', data: { topic: 'claude-lab/s/{{ name }}/cmd', payload: 'continue' } }] },
      { conditions: [{ condition: 'template', value_template: "{{ act == 'STOP' }}" }],
        sequence: [{ action: 'mqtt.publish', data: { topic: 'claude-lab/s/{{ name }}/cmd', payload: 'stop' } }] },
    ] },
  ],
};

for (const [id, cfg] of [['claude_lab_notify', notify], ['claude_lab_notification_actions', actions]]) {
  await api('POST', `/api/config/automation/config/${id}`, cfg);
  console.log('automation', id, 'ok');
}

// 3) Dashboard via the WebSocket API (Node 22 has a global WebSocket).
// The console card's template and CSS live in their own files; string values equal to a placeholder are swapped in.
const placeholders = {
  __CONSOLE_TEMPLATE__: fs.readFileSync(path.join(here, 'console.md.j2'), 'utf8'),
  __CONSOLE_CSS__: fs.readFileSync(path.join(here, 'console.css'), 'utf8'),
};
const fill = v => typeof v === 'string' ? (placeholders[v] ?? v.replaceAll('__CLAUDE_LAB_URL__', CLAUDE_LAB_URL))
  : Array.isArray(v) ? v.map(fill)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v;
const dashboard = fill(JSON.parse(fs.readFileSync(path.join(here, 'dashboard.json'), 'utf8')));
const ws = new WebSocket(HA_URL.replace(/^http/, 'ws') + '/api/websocket');
let msgId = 0; const pending = new Map();
const call = msg => new Promise((resolve, reject) => { const id = ++msgId; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, ...msg })); });
await new Promise((resolve, reject) => {
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: HA_TOKEN }));
    else if (m.type === 'auth_ok') resolve();
    else if (m.type === 'auth_invalid') reject(new Error('auth_invalid'));
    else if (m.type === 'result' && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.success ? p.resolve(m.result) : p.reject(new Error(JSON.stringify(m.error))); }
  };
  ws.onerror = e => reject(new Error(e.message || 'websocket error'));
});
const boards = await call({ type: 'lovelace/dashboards/list' });
if (!boards.some(b => b.url_path === 'claude-lab')) {
  await call({ type: 'lovelace/dashboards/create', url_path: 'claude-lab', title: 'Claude', icon: 'mdi:console-line', show_in_sidebar: true, require_admin: false, mode: 'storage' });
  console.log('dashboard claude-lab created');
}
await call({ type: 'lovelace/config/save', url_path: 'claude-lab', config: dashboard });
console.log('dashboard claude-lab saved');
ws.close();

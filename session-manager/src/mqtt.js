// Home Assistant bridge over MQTT: auto-discovery of one HA device per session plus a manager device.
//
// Topics (base = claude-lab):
//   <base>/status                         online/offline (LWT)
//   <base>/manager/state                  {"running": n, "total": n, "templates": [...]}
//   <base>/manager/template[/set]         selected template for "Create session"
//   <base>/manager/prompt[/set]           initial prompt for "Create session"
//   <base>/manager/cmd                    "create"
//   <base>/s/<name>/state                 session JSON
//   <base>/s/<name>/event                 {"event_type": "...", ...}
//   <base>/s/<name>/cmd                   stop | start | restart | interrupt | continue | delete
//   <base>/s/<name>/prompt                text typed into Claude
import mqtt from 'mqtt';
import { publicSession } from './store.js';

export const EVENT_TYPES = ['turn_finished', 'turn_failed', 'needs_input', 'pr_opened', 'session_ended'];
const slug = name => name.replace(/-/g, '_');

/** Discovery configs for one session: [{component, key, config}]. Pure, for testing. */
export function sessionDiscovery(s, { base, publicUrl }) {
  const id = `claude_lab_${slug(s.name)}`;
  const t = `${base}/s/${s.name}`;
  const device = {
    identifiers: [id],
    name: `Claude ${s.name}`,
    manufacturer: 'claude-lab',
    model: s.template || 'session',
    via_device: 'claude_lab_manager',
    configuration_url: `${publicUrl}/s/${s.name}/`,
  };
  const common = key => ({
    unique_id: `${id}_${key}`,
    availability_topic: `${base}/status`,
    device,
  });
  const ent = (component, key, cfg) => ({
    component, key,
    config: { ...common(key), default_entity_id: `${component}.${id}_${key}`, ...cfg },
  });
  const attrs = `${t}/state`;
  return [
    ent('sensor', 'status', {
      name: 'Status', state_topic: attrs, value_template: '{{ value_json.status }}', icon: 'mdi:robot',
      json_attributes_topic: attrs,
      json_attributes_template: '{{ {"repo": value_json.get("repo"), "branch": value_json.get("branch"), "template": value_json.get("template"), "profile": value_json.get("profile"), "notify": value_json.get("notify"), "prs": value_json.get("prs"), "terminal_url": value_json.get("terminalUrl"), "last_tool": value_json.get("lastTool"), "working_since": value_json.get("workingSince"), "container": value_json.get("container"), "previews": value_json.get("previews"), "services": (value_json.get("services") or []) | map(attribute="id") | list} | tojson }}',
    }),
    ent('sensor', 'last_message', {
      name: 'Last message', state_topic: attrs, icon: 'mdi:message-text',
      value_template: '{{ (value_json.lastMessage or "")[:250] }}',
      json_attributes_topic: attrs,
      json_attributes_template: '{{ {"full": value_json.get("lastMessage"), "notification": value_json.get("lastNotification")} | tojson }}',
    }),
    ent('sensor', 'last_prompt', {
      name: 'Last prompt', state_topic: attrs, icon: 'mdi:account-voice',
      value_template: '{{ (value_json.lastPrompt or "")[:250] }}',
    }),
    ent('sensor', 'branch', { name: 'Branch', state_topic: attrs, value_template: '{{ value_json.branch or "" }}', icon: 'mdi:source-branch' }),
    ent('binary_sensor', 'needs_attention', {
      name: 'Needs attention', state_topic: attrs, icon: 'mdi:bell-ring',
      value_template: '{{ "ON" if value_json.needsAttention else "OFF" }}',
    }),
    ent('text', 'prompt', {
      name: 'Prompt', command_topic: `${t}/prompt`, mode: 'text', max: 255, icon: 'mdi:send',
    }),
    ...[['stop', 'Stop', 'mdi:stop'], ['start', 'Start', 'mdi:play'], ['restart', 'Restart', 'mdi:restart'],
      ['interrupt', 'Interrupt', 'mdi:hand-back-left'], ['continue', 'Continue', 'mdi:play-speed']]
      .map(([k, label, icon]) => ent('button', k, { name: label, command_topic: `${t}/cmd`, payload_press: k, icon })),
    ent('event', 'event', {
      name: 'Event', state_topic: `${t}/event`, event_types: EVENT_TYPES, icon: 'mdi:bell',
    }),
  ];
}

export function managerDiscovery({ base, publicUrl, templates }) {
  const device = { identifiers: ['claude_lab_manager'], name: 'Claude Lab', manufacturer: 'claude-lab', model: 'session manager', configuration_url: publicUrl };
  const ent = (component, key, cfg) => ({
    component, key,
    config: { unique_id: `claude_lab_manager_${key}`, default_entity_id: `${component}.claude_lab_${key}`, availability_topic: `${base}/status`, device, ...cfg },
  });
  return [
    ent('sensor', 'running_sessions', { name: 'Running sessions', state_topic: `${base}/manager/state`, value_template: '{{ value_json.running }}', icon: 'mdi:robot-outline', state_class: 'measurement', json_attributes_topic: `${base}/manager/state` }),
    ent('select', 'template', { name: 'Template', options: templates.length ? templates : ['(none)'], command_topic: `${base}/manager/template/set`, state_topic: `${base}/manager/template`, icon: 'mdi:file-document-outline' }),
    ent('text', 'new_session_prompt', { name: 'New session prompt', command_topic: `${base}/manager/prompt/set`, state_topic: `${base}/manager/prompt`, mode: 'text', max: 255, icon: 'mdi:text' }),
    ent('sensor', 'last_error', { name: 'Last error', state_topic: `${base}/manager/error`, value_template: '{{ value_json.message[:250] }}', json_attributes_topic: `${base}/manager/error`, icon: 'mdi:alert-circle-outline' }),
    ent('button', 'create_session', { name: 'Create session', command_topic: `${base}/manager/cmd`, payload_press: 'create', icon: 'mdi:plus-circle' }),
  ];
}

export class HaBridge {
  constructor({ config, store, sessions, getTemplates }) {
    this.config = config;
    this.store = store;
    this.sessions = sessions;
    this.getTemplates = getTemplates;
    this.base = config.mqttBaseTopic;
    this.client = null;
    this.selectedTemplate = null;
    this.newPrompt = '';
  }

  start() {
    if (!this.config.mqttUrl) { console.log('[mqtt] MQTT_URL not set; Home Assistant bridge disabled'); return; }
    const c = this.client = mqtt.connect(this.config.mqttUrl, {
      username: this.config.mqttUsername, password: this.config.mqttPassword,
      clientId: `claude-lab-${Math.random().toString(16).slice(2, 8)}`,
      will: { topic: `${this.base}/status`, payload: 'offline', retain: true, qos: 1 },
      reconnectPeriod: 5000,
    });
    c.on('connect', () => {
      console.log(`[mqtt] connected to ${this.config.mqttUrl}`);
      c.subscribe([`${this.base}/s/+/cmd`, `${this.base}/s/+/prompt`, `${this.base}/manager/#`, `${this.config.haDiscoveryPrefix}/status`]);
      this.publishAll();
    });
    c.on('error', e => console.error(`[mqtt] ${e.message}`));
    c.on('message', (topic, buf) => this.onMessage(topic, buf.toString()).catch(e => {
      console.error(`[mqtt] ${topic}: ${e.message}`);
      this.pub(`${this.base}/manager/error`, { message: e.message, topic, at: new Date().toISOString() });
    }));

    this.store.on('change', s => { this.publishSession(s); this.publishManagerState(); });
    this.store.on('remove', name => { this.unpublishSession(name); this.publishManagerState(); });
    this.store.on('event', (name, ev) => this.pub(`${this.base}/s/${name}/event`, { event_type: ev.type, ...(ev.data || {}) }, false));
  }

  pub(topic, payload, retain = true) {
    if (!this.client?.connected) return;
    this.client.publish(topic, typeof payload === 'string' ? payload : JSON.stringify(payload), { retain, qos: 1 });
  }

  publishAll() {
    this.pub(`${this.base}/status`, 'online');
    const templates = [...this.getTemplates().keys()];
    if (!this.selectedTemplate || !templates.includes(this.selectedTemplate)) this.selectedTemplate = templates[0] || '(none)';
    for (const d of managerDiscovery({ base: this.base, publicUrl: this.config.publicUrl, templates })) {
      this.pub(`${this.config.haDiscoveryPrefix}/${d.component}/claude_lab_manager/${d.key}/config`, d.config);
    }
    this.pub(`${this.base}/manager/template`, this.selectedTemplate);
    this.pub(`${this.base}/manager/prompt`, this.newPrompt);
    this.publishManagerState();
    for (const s of this.store.list()) this.publishSession(s);
  }

  publishManagerState() {
    const all = this.store.list();
    this.pub(`${this.base}/manager/state`, {
      running: all.filter(s => s.container === 'running').length,
      total: all.length,
      attention: all.filter(s => s.needsAttention).map(s => s.name),
      max_running: this.config.maxRunningSessions,
      url: this.config.publicUrl,
    });
  }

  publishSession(s) {
    const id = `claude_lab_${slug(s.name)}`;
    for (const d of sessionDiscovery(s, { base: this.base, publicUrl: this.config.publicUrl })) {
      this.pub(`${this.config.haDiscoveryPrefix}/${d.component}/${id}/${d.key}/config`, d.config);
    }
    this.pub(`${this.base}/s/${s.name}/state`, publicSession(s, this.config.publicUrl));
  }

  unpublishSession(name) {
    const id = `claude_lab_${slug(name)}`;
    for (const d of sessionDiscovery({ name }, { base: this.base, publicUrl: this.config.publicUrl })) {
      this.pub(`${this.config.haDiscoveryPrefix}/${d.component}/${id}/${d.key}/config`, '');
    }
    this.pub(`${this.base}/s/${name}/state`, '');
  }

  async onMessage(topic, payload) {
    if (topic === `${this.config.haDiscoveryPrefix}/status`) { if (payload === 'online') this.publishAll(); return; }
    const parts = topic.slice(this.base.length + 1).split('/');
    if (parts[0] === 'manager') {
      if (parts[1] === 'template' && parts[2] === 'set') { this.selectedTemplate = payload; this.pub(`${this.base}/manager/template`, payload); }
      else if (parts[1] === 'prompt' && parts[2] === 'set') { this.newPrompt = payload; this.pub(`${this.base}/manager/prompt`, payload); }
      else if (parts[1] === 'cmd' && payload === 'create') {
        const s = await this.sessions.create({ template: this.selectedTemplate, prompt: this.newPrompt || undefined });
        console.log(`[mqtt] created session ${s.name} from HA`);
        this.newPrompt = '';
        this.pub(`${this.base}/manager/prompt`, '');
      }
      return;
    }
    if (parts[0] !== 's' || parts.length !== 3) return;
    const [, name, kind] = parts;
    if (kind === 'prompt') return this.sessions.prompt(name, payload);
    if (kind === 'cmd') {
      switch (payload) {
        case 'stop': return this.sessions.stop(name);
        case 'start': return this.sessions.start(name);
        case 'restart': return this.sessions.restart(name);
        case 'interrupt': return this.sessions.sendKeys(name, 'Escape');
        case 'continue': return this.sessions.prompt(name, 'continue');
        case 'delete': return this.sessions.remove(name);
        default: console.warn(`[mqtt] unknown command ${payload} for ${name}`);
      }
    }
  }
}

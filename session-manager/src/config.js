// Runtime configuration, all from environment variables (see docker-compose.yml).
const env = process.env;
const int = (v, d) => (v === undefined || v === '' ? d : Number.parseInt(v, 10));
const bool = (v, d = false) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

export const config = {
  port: int(env.PORT, 8080),
  dataDir: env.DATA_DIR || '/data',
  templatesDir: env.TEMPLATES_DIR || '/config/sessions',
  servicesFile: env.SERVICES_FILE || '/config/services.yaml',
  secretsDir: env.SECRETS_DIR || '/secrets',

  // Public base URL of the manager (the tailscale serve URL), used for links in HA and the UI.
  publicUrl: (env.PUBLIC_URL || 'http://localhost:8080').replace(/\/$/, ''),

  // Docker
  managerContainer: env.MANAGER_CONTAINER || 'claude-lab-manager',
  controlNetwork: env.CONTROL_NETWORK || 'claude-lab_control',
  sessionImage: env.SESSION_IMAGE || 'claude-lab/session:latest',
  dindImage: env.DIND_IMAGE || 'claude-lab/dind:latest',
  maxRunningSessions: int(env.MAX_RUNNING_SESSIONS, 3),
  defaults: {
    cpus: Number(env.DEFAULT_CPUS || 4),
    memory: env.DEFAULT_MEMORY || '8g',
    dindCpus: Number(env.DEFAULT_DIND_CPUS || 4),
    dindMemory: env.DEFAULT_DIND_MEMORY || '8g',
  },
  // Manager ports used for web previews (also published by the gateway and by tailscale serve).
  previewPorts: env.PREVIEW_PORTS || '9001-9010',
  // Largest accepted file upload.
  uploadLimitBytes: int(env.UPLOAD_LIMIT_MB, 4096) * 1024 * 1024,
  reconcileIntervalMs: int(env.RECONCILE_INTERVAL_MS, 15000),

  // Auth
  trustTailscaleHeaders: bool(env.TRUST_TAILSCALE_HEADERS, true),
  allowedTailscaleUsers: (env.ALLOWED_TAILSCALE_USERS || '').split(',').map(s => s.trim()).filter(Boolean),

  // MQTT / Home Assistant
  mqttUrl: env.MQTT_URL || '',
  mqttUsername: env.MQTT_USERNAME || undefined,
  mqttPassword: env.MQTT_PASSWORD || undefined,
  mqttBaseTopic: env.MQTT_BASE_TOPIC || 'claude-lab',
  haDiscoveryPrefix: env.HA_DISCOVERY_PREFIX || 'homeassistant',
};

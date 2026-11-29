// In-memory session state, persisted to DATA_DIR/sessions.json. Emits:
//   'change' (session)            whenever a session's state changes
//   'remove' (name)               when a session is deleted
//   'event'  (name, {type, data}) for discrete events (turn_finished, pr_opened, ...)
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { previewUrl } from './previews.js';

export class Store extends EventEmitter {
  constructor(dataDir) {
    super();
    this.file = dataDir ? path.join(dataDir, 'sessions.json') : null;
    this.sessions = new Map();
    this._saveTimer = null;
    if (this.file && fs.existsSync(this.file)) {
      try {
        for (const s of JSON.parse(fs.readFileSync(this.file, 'utf8'))) this.sessions.set(s.name, s);
      } catch (e) {
        console.error(`[store] cannot read ${this.file}: ${e.message}`);
      }
    }
  }

  list() { return [...this.sessions.values()].sort((a, b) => a.name.localeCompare(b.name)); }
  get(name) { return this.sessions.get(name); }
  has(name) { return this.sessions.has(name); }

  upsert(name, patch) {
    const prev = this.sessions.get(name) || { name, createdAt: new Date().toISOString(), prs: [] };
    const next = { ...prev, ...patch, name, updatedAt: new Date().toISOString() };
    const changed = JSON.stringify({ ...prev, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 });
    this.sessions.set(name, next);
    if (changed) { this._scheduleSave(); this.emit('change', next); }
    return next;
  }

  remove(name) {
    if (this.sessions.delete(name)) { this._scheduleSave(); this.emit('remove', name); }
  }

  event(name, ev) { this.emit('event', name, ev); }

  _scheduleSave() {
    if (!this.file || this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = null; this.saveNow(); }, 250);
  }

  saveNow() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2));
    fs.renameSync(tmp, this.file);
  }
}

/** Public view of a session: no hook token; links for the terminal and previews. */
export function publicSession(s, publicUrl) {
  const { hookToken, ...rest } = s;
  return {
    ...rest,
    terminalUrl: `${publicUrl}/s/${s.name}/`,
    previews: (s.previews || []).map(p => ({ ...p, url: previewUrl(publicUrl, p.slot) })),
  };
}

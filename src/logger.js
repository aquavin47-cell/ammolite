// ammolite/src/logger.js — JSONL trades/events + state.json.
// TIDAK PERNAH menulis private key / token ke file apa pun.
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export class Logger {
  constructor(dataDir) {
    this.dataDir = dataDir;
    mkdirSync(dataDir, { recursive: true });
    this.tradesPath = join(dataDir, 'trades.jsonl');
    this.eventsPath = join(dataDir, 'events.jsonl');
    this.statePath = join(dataDir, 'state.json');
  }

  _append(path, obj) {
    appendFileSync(path, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
  }

  trade(obj) {
    this._append(this.tradesPath, obj);
  }

  event(type, detail = {}) {
    this._append(this.eventsPath, { type, ...detail });
  }

  // Tulis state atomik (tmp + rename) supaya tidak korup bila proses mati mendadak.
  saveState(state) {
    const tmp = this.statePath + '.tmp';
    writeFileSync(tmp, JSON.stringify({ savedAt: new Date().toISOString(), ...state }, null, 2));
    renameSync(tmp, this.statePath);
  }

  loadState() {
    try {
      if (!existsSync(this.statePath)) return null;
      return JSON.parse(readFileSync(this.statePath, 'utf8'));
    } catch {
      return null;
    }
  }
}

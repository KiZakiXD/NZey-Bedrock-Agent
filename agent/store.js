'use strict';

const fs = require('fs');
const path = require('path');
const { ROOT } = require('./config');

class Store {
  constructor(dataDir = path.join(ROOT, 'data')) {
    this.dataDir = dataDir;
    this.memoryPath = path.join(dataDir, 'memory.json');
    this.statusPath = path.join(dataDir, 'status.json');
    this.eventsPath = path.join(dataDir, 'events.jsonl');
    fs.mkdirSync(dataDir, { recursive: true });
    this.memory = this.readJson(this.memoryPath, {
      home: null,
      oneBlock: null,
      storage: null,
      zones: {},
      protectedZones: [{ x: -7, y: 69, z: -201, radius: 8, label: 'pohon sarang lebah' }],
      stats: { mined: 0, deposited: 0, built: 0, deaths: 0 },
    });
    this.events = [];
  }

  readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  saveMemory() {
    fs.writeFileSync(this.memoryPath, `${JSON.stringify(this.memory, null, 2)}\n`);
  }

  setMemory(key, value) {
    this.memory[key] = value;
    this.saveMemory();
  }

  addStat(key, amount = 1) {
    this.memory.stats[key] = (this.memory.stats[key] || 0) + amount;
    this.saveMemory();
  }

  event(type, message, data = {}) {
    const entry = { at: new Date().toISOString(), type, message, data };
    this.events.push(entry);
    if (this.events.length > 200) this.events.shift();
    fs.appendFileSync(this.eventsPath, `${JSON.stringify(entry)}\n`);
    console.log(`[${entry.at}] ${type}: ${message}`);
    return entry;
  }

  writeStatus(status) {
    const payload = { ...status, updatedAt: new Date().toISOString(), recentEvents: this.events.slice(-30) };
    fs.writeFileSync(this.statusPath, `${JSON.stringify(payload, null, 2)}\n`);
    return payload;
  }
}

module.exports = { Store };

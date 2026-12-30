'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function deepMerge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    if (value && typeof value === 'object' && !Array.isArray(value) && base[key]) {
      result[key] = deepMerge(base[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function loadConfig(configPath = process.env.NZEY_CONFIG || path.join(ROOT, 'config.json')) {
  const examplePath = path.join(ROOT, 'config.example.json');
  const defaults = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  if (!fs.existsSync(configPath)) {
    throw new Error('config.json belum ada. Jalankan npm run setup terlebih dahulu.');
  }
  const userConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const config = deepMerge(defaults, userConfig);

  if (config.edition !== 'bedrock-realm') {
    throw new Error('edition harus "bedrock-realm" untuk versi ini.');
  }
  if (!config.realm.name && !config.realm.id && !config.realm.invite) {
    throw new Error('Nama, ID, atau invite Realm belum diisi di config.json.');
  }
  if (config.account.auth !== 'microsoft') {
    throw new Error('Realm Bedrock memerlukan account.auth "microsoft".');
  }
  if (!config.account.username) throw new Error('account.username belum diisi.');
  if (!Array.isArray(config.owners) || config.owners.length === 0) {
    throw new Error('owners harus berisi username owner yang boleh memberi perintah.');
  }
  config.account.profilesFolder = path.resolve(ROOT, config.account.profilesFolder || './auth');
  return config;
}

module.exports = { ROOT, loadConfig, deepMerge };

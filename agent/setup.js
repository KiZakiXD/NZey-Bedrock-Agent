'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { ROOT } = require('./config');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (question, fallback = '') => new Promise((resolve) => {
  rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `, (answer) => {
    resolve(answer.trim() || fallback);
  });
});

async function main() {
  console.log('Setup N\'Zey OneBlock Agent - Bedrock Realm');
  console.log('Password tidak diminta dan tidak disimpan. Login Microsoft memakai device code saat bot pertama jalan.');
  console.log('Akun bot harus sudah di-invite ke Realm sebelum bot dijalankan.\n');

  const realmName = await ask('Nama Realm persis seperti di Minecraft');
  const username = await ask('Email Microsoft/Xbox akun bot');
  const ownersInput = await ask('Gamertag owner, pisahkan koma jika lebih dari satu');
  const owners = ownersInput.split(',').map((value) => value.trim()).filter(Boolean);
  const version = await ask('Versi Bedrock yang didukung bedboo', '1.26.70');

  if (!realmName || !username || owners.length === 0) {
    throw new Error('Nama Realm, akun bot, dan gamertag owner wajib diisi.');
  }

  const config = {
    edition: 'bedrock-realm',
    realm: { name: realmName, id: '', invite: '' },
    account: { auth: 'microsoft', username, profilesFolder: './auth' },
    owners,
    connection: { version, transport: 'nethernet' },
    bridge: { host: '127.0.0.1', port: 8791, token: '' },
    behavior: {
      autoReconnect: true,
      reconnectDelayMs: 15000,
      maxReconnects: 20,
      mineBatch: 64,
      inventoryDepositAt: 32,
      keepFood: 8,
      keepScaffold: 32,
    },
  };

  fs.mkdirSync(path.join(ROOT, 'auth'), { recursive: true });
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  console.log('\nconfig.json tersimpan. Jalankan start.bat.');
  rl.close();
}

main().catch((error) => {
  console.error(error.message);
  rl.close();
  process.exitCode = 1;
});

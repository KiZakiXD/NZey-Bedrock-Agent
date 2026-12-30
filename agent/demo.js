'use strict';

const { getBlueprint, materialList } = require('./blueprints');
const { decideNextTask } = require('./planner');
const { Store } = require('./store');
const { startBridge } = require('./bridge');

const store = new Store();
const demoState = {
  connected: false,
  demo: true,
  username: 'HutaoDemo',
  health: 20,
  food: 18,
  position: { x: 0, y: 64, z: 0 },
  inventory: [
    { name: 'oak_planks', count: 96 },
    { name: 'oak_fence', count: 32 },
    { name: 'bread', count: 8, food: true },
    { name: 'stone_pickaxe', count: 1 },
  ],
  memory: store.memory,
};

const config = { bridge: { host: '127.0.0.1', port: Number(process.env.PORT || 8791), token: '' } };
const bridge = startBridge({
  config,
  store,
  getStatus: () => store.writeStatus(demoState),
  onCommand: async (command) => {
    if (command.startsWith('plan build')) {
      const blueprint = command.split(/\s+/)[2] || 'platform';
      return decideNextTask(demoState, { type: 'build', blueprint, mineBatch: 64 });
    }
    if (command.startsWith('materials')) {
      const blueprint = getBlueprint(command.split(/\s+/)[1] || 'platform');
      return blueprint ? materialList(blueprint) : 'Blueprint tidak dikenal';
    }
    return `Demo menerima perintah: ${command}`;
  },
});

console.log('Mode demo berjalan tanpa koneksi Minecraft.');
console.log(`Dashboard: http://127.0.0.1:${config.bridge.port}`);
console.log('Tekan Ctrl+C untuk berhenti.');
process.on('SIGINT', () => {
  bridge.close();
  process.exit(0);
});

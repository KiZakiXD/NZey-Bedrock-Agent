'use strict';

const { loadConfig } = require('./config');
const { Store } = require('./store');
const { OneBlockAgent } = require('./bot');
const { startBridge } = require('./bridge');
const { startRelay } = require('./relay');

function main() {
  const config = loadConfig();
  const store = new Store();
  const agent = new OneBlockAgent(config, store);
  const bridge = startBridge({
    config,
    store,
    getStatus: () => agent.writeStatus(),
    onCommand: (command, source) => agent.executeCommandText(command, source),
  });

  const relay = startRelay({
    config,
    store,
    getStatus: () => agent.writeStatus(),
    onCommand: (command, source) => agent.executeCommandText(command, source),
  });

  const statusTimer = setInterval(() => agent.writeStatus(), 5000);
  const shutdown = () => {
    clearInterval(statusTimer);
    bridge.close();
    relay.close();
    agent.shutdown();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  agent.start();
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

'use strict';

// Klien relay: bot terhubung keluar (outbound) ke relay server lewat WSS,
// sehingga laptop tidak membuka port masuk apa pun. Relay meneruskan
// perintah dari the controller; hasil dan status dikirim balik lewat koneksi yang sama.

function startRelay({ config, store, getStatus, onCommand }) {
  const relay = config.relay || {};
  if (!relay.enabled || !relay.url || !relay.token) {
    store.event('relay', 'Relay tidak aktif (config.relay belum lengkap).');
    return { close() {} };
  }
  if (typeof WebSocket === 'undefined') {
    store.event('error', 'WebSocket global tidak tersedia; relay memerlukan Node.js 22 atau lebih baru.');
    return { close() {} };
  }

  let socket = null;
  let closed = false;
  let attempt = 0;
  let reconnectTimer = null;
  let statusTimer = null;
  let pingTimer = null;

  const send = (object) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(object));
    }
  };

  const scheduleReconnect = () => {
    if (closed) return;
    attempt += 1;
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(attempt - 1, 5));
    store.event('relay', `Relay terputus; mencoba lagi dalam ${Math.round(delay / 1000)} detik.`);
    reconnectTimer = setTimeout(connect, delay);
  };

  function connect() {
    if (closed) return;
    socket = new WebSocket(relay.url);

    socket.addEventListener('open', () => {
      send({ type: 'auth', token: relay.token, status: safeStatus() });
    });

    socket.addEventListener('message', async (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.type === 'auth-ok') {
        attempt = 0;
        store.event('relay', 'Terhubung ke relay; the controller dapat mengirim perintah dari chat.');
        clearInterval(statusTimer);
        clearInterval(pingTimer);
        statusTimer = setInterval(() => send({ type: 'status', status: safeStatus() }), 10_000);
        pingTimer = setInterval(() => send({ type: 'ping' }), 25_000);
        return;
      }
      if (message.type === 'auth-failed') {
        store.event('error', 'Relay menolak token bot. Periksa config.relay.token.');
        closed = true;
        socket.close();
        return;
      }
      if (message.type === 'command' && message.id && message.command) {
        store.event('relay', `Perintah dari the controller: ${message.command}`);
        try {
          const result = await onCommand(String(message.command), 'relay');
          send({
            type: 'result',
            id: message.id,
            command: message.command,
            ok: true,
            result: result == null ? null : String(result),
            status: safeStatus(),
          });
        } catch (error) {
          send({
            type: 'result',
            id: message.id,
            command: message.command,
            ok: false,
            error: error.message,
            status: safeStatus(),
          });
        }
      }
    });

    socket.addEventListener('close', () => {
      clearInterval(statusTimer);
      clearInterval(pingTimer);
      scheduleReconnect();
    });
    socket.addEventListener('error', () => {
      // Event close menyusul dan menangani reconnect.
    });
  }

  function safeStatus() {
    try {
      const status = getStatus();
      return {
        connected: status.connected,
        username: status.username,
        position: status.position,
        health: status.health,
        food: status.food,
        currentTask: status.currentTask,
        goal: status.goal,
        inventory: status.inventory,
        memory: status.memory,
        players: status.players || [],
        updatedAt: status.updatedAt,
      };
    } catch {
      return null;
    }
  }

  connect();

  return {
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearInterval(statusTimer);
      clearInterval(pingTimer);
      if (socket) socket.close();
    },
    sendEvent(eventType, message) {
      send({ type: 'event', eventType, message });
    },
  };
}

module.exports = { startRelay };

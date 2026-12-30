'use strict';

const bedboo = require('bedboo');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const collectBlock = require('mineflayer-collectblock').plugin;
const { parseCommand, parseCoords, isOwner } = require('./commands');
const { decideNextTask, decideAutoTask } = require('./planner');
const skills = require('./skills');
const { createEntityTracker } = require('./entity-tracker');
const { TaskQueue } = require('./task-queue');
const scaffold = require('./scaffold');

class OneBlockAgent {
  constructor(config, store) {
    this.config = config;
    this.store = store;
    this.bot = null;
    this.connected = false;
    this.currentTask = null;
    this.tasks = new TaskQueue({
      windDownMs: 8000,
      onHalt: () => this.haltControls(),
      onEvent: (event) => {
        this.currentTask = this.tasks.current
          ? { ...this.tasks.current, cancelled: this.tasks.current.state === 'winding-down' || this.tasks.current.state === 'stuck' }
          : null;
        if (event.type === 'stuck') {
          this.store.event('warning', `Tugas ${event.task.name} tidak berhenti dalam batas wind-down; tugas baru tidak dimulai.`);
        }
        this.writeStatus();
      },
    });
    this.goal = { type: 'idle' };
    this.reconnects = 0;
    this.shuttingDown = false;
    this.blockBreakCounts = new Map();
    this.autoEnabled = config.auto !== false;
    this.autoState = { lastDecision: null, lastReason: null, cooldownUntil: 0, huntCooldownUntil: 0, sleepNight: null };
    this.autoTimer = null;
    this.autoRunning = false;
    this.manualHoldUntil = 0;
    this.storageSearchAt = 0;
    this.watchdogTimer = null;
    this.watchdogSample = null;
    this.watchdogRunning = false;
    this.hasSpawned = false;
    this.pendingRespawnReport = false;
  }

  ctx(task = {}) {
    return {
      bot: this.bot,
      store: this.store,
      config: this.config,
      taskId: task.id || null,
      taskName: task.name || null,
      generation: task.generation || null,
      signal: task.signal || null,
      heartbeat: task.heartbeat || (() => false),
      step: task.step || (() => false),
      shouldStop: () => Boolean((task.shouldStop && task.shouldStop())
        || task.cancelled || this.shuttingDown || !this.connected),
      throwIfStopped: () => {
        if (task.throwIfStopped) task.throwIfStopped();
        if (this.shuttingDown || !this.connected) throw new Error('Bot tidak terhubung atau sedang dimatikan.');
      },
      setBuildMovements: (bounds) => this.configureMovements(bounds),
      restoreMovements: () => this.configureMovements(null),
    };
  }

  start() {
    const realmConfig = this.config.realm || {};
    const realms = {};
    if (realmConfig.id) realms.realmId = String(realmConfig.id);
    else if (realmConfig.invite) realms.realmInvite = realmConfig.invite;
    else {
      realms.pickRealm = (available) => {
        const names = available.map((realm) => realm.name).filter(Boolean);
        this.store.event('connect', `Realm yang bisa dimasuki akun bot: ${names.join(', ') || '(tanpa nama)'}`);
        const wanted = String(realmConfig.name || '').trim().toLowerCase();
        return available.find((realm) => String(realm.name || '').trim().toLowerCase() === wanted)
          || (available.length === 1 ? available[0] : null);
      };
    }
    const options = {
      username: this.config.account.username,
      auth: 'microsoft',
      profilesFolder: this.config.account.profilesFolder,
      version: this.config.connection.version || '1.26.70',
      transport: this.config.connection.transport || 'nethernet',
      nethernet: { signalling: 'services' },
      realms,
      hideErrors: false,
    };
    this.store.event('connect', `Menghubungkan ke Realm Bedrock ${realmConfig.name || realmConfig.id || '(invite)'}`);
    this.bot = bedboo.createBot(options);
    // Tracker packet mentah: mengisi bot.entities dari add_entity langsung
    // dan menghitung packet entity untuk diagnostik scan.
    this.entityTracker = createEntityTracker(this.bot);
    this.entityTracker.attach();
    this.bot.loadPlugin(pathfinder);
    this.bot.loadPlugin(collectBlock);
    this.bindEvents();
  }

  bindEvents() {
    const bot = this.bot;
    bot.on('spawn', () => {
      this.connected = true;
      this.reconnects = 0;
      this.configureMovements();
      this.store.event('spawn', `Bot masuk sebagai ${bot.username} di ${bot.entity.position}`);
      // Bot tidak mengirim chat in-game; status hanya lewat relay/log.
      if (this.pendingRespawnReport) {
        this.pendingRespawnReport = false;
        this.store.event('spawn', `Respawn di ${bot.entity.position}, HP ${bot.health}/20, food ${bot.food}/20.`);
      }
      this.hasSpawned = true;
      this.startAutoLoop();
      this.startWatchdog();
      this.writeStatus();
    });

    bot.on('chat', (username, message) => {
      if (username === bot.username) return;
      this.handleChat(username, message).catch((error) => this.reportError(error, username));
    });
    bot.on('whisper', (username, message) => {
      this.handleChat(username, message, true).catch((error) => this.reportError(error, username));
    });

    bot.on('health', () => this.writeStatus());
    bot.on('death', () => {
      this.store.addStat('deaths', 1);
      this.store.event('warning', 'Bot mati, mencoba respawn otomatis');
      this.stopCurrentTask();
      this.pendingRespawnReport = true;
      setTimeout(() => {
        try { if (bot.isAlive === false && typeof bot.respawn === 'function') bot.respawn(); } catch { /* server mungkin respawn sendiri */ }
      }, 1500);
    });
    bot.on('kicked', (reason) => {
      this.connected = false;
      this.store.event('error', `Bot dikeluarkan server: ${JSON.stringify(reason)}`);
    });
    bot.on('error', (error) => this.store.event('error', error.message));
    bot.on('end', (reason) => {
      this.connected = false;
      this.stopCurrentTask();
      this.store.event('disconnect', `Koneksi berakhir: ${reason || 'tanpa alasan'}`);
      this.scheduleReconnect();
    });

    // Deteksi kandidat OneBlock: koordinat yang berulang kali berubah dari blok menjadi air
    // di dekat owner. Koordinat tetap harus dikonfirmasi lewat perintah setoneblock.
    bot.on('blockUpdate', (oldBlock, newBlock) => {
      // Scaffold sementara yang terpasang saat tugas berjalan dicatat ke
      // ledger agar wajib dibongkar; blok blueprint tidak dicatat.
      try {
        skills.recordScaffoldFromBlockUpdate(
          this.store, oldBlock, newBlock, this.currentTask ? this.currentTask.name : null);
      } catch { /* ledger tidak boleh mengganggu koneksi */ }
      if (!oldBlock || !newBlock || oldBlock.name === 'air' || newBlock.name !== 'air') return;
      const key = `${oldBlock.position.x},${oldBlock.position.y},${oldBlock.position.z}`;
      const count = (this.blockBreakCounts.get(key) || 0) + 1;
      this.blockBreakCounts.set(key, count);
      if (count === 5 && !this.store.memory.oneBlock) {
        this.store.event('hint', `Kandidat OneBlock terdeteksi di ${key}. Konfirmasi: hutao setoneblock ${key.replaceAll(',', ' ')}`);
      }
    });
  }

  configureMovements(buildBounds = null) {
    const movements = new Movements(this.bot);
    // Pathfinder hanya boleh menggali daun agar bot dapat keluar dari tajuk
    // pohon; blok bangunan, chest, dan blok lain tetap tidak boleh dirusak.
    // Zona terlindungi juga dikecualikan dari penggalian.
    movements.canDig = true;
    movements.digCost = 2;
    movements.exclusionAreasBreak = [(block) => {
      if (!skills.isLeavesBlock(block)) return 100;
      if (skills.isProtectedPosition(block.position, skills.ensureDefaultProtectedZones(this.store))) return 100;
      return 0;
    }];
    movements.allowParkour = false;
    movements.allowSprinting = false;
    movements.allow1by1towers = false;
    movements.maxDropDown = 1;
    // Pathfinder TIDAK boleh memasang scaffold sama sekali. Planks/cobble
    // sebagai scaffold terbukti berubah jadi jembatan langit permanen saat
    // membangun rumah. Bot hanya berjalan di blok yang sudah ada; naik
    // memakai tangga/fondasi, dan scaffold manual dicatat di ledger.
    movements.scafoldingBlocks = [];
    if (buildBounds) {
      // Saat build: pathfinder dilarang menggali/memasang scaffold di dalam
      // bounds struktur (+1 layer), menara 1x1 mati. Ini pencegahan utama
      // jembatan langit; ledger hanya jaring pengaman kedua.
      scaffold.configureBuildMovements(movements, {
        bounds: buildBounds,
        protectedZones: skills.ensureDefaultProtectedZones(this.store),
      });
    }
    this.bot.pathfinder.setMovements(movements);
    if ('thinkTimeout' in this.bot.pathfinder) this.bot.pathfinder.thinkTimeout = 3000;
  }

  scheduleReconnect() {
    if (this.shuttingDown || !this.config.behavior.autoReconnect) return;
    if (this.reconnects >= (this.config.behavior.maxReconnects || 20)) {
      this.store.event('error', 'Batas reconnect tercapai. Periksa server/akun lalu jalankan ulang.');
      return;
    }
    this.reconnects += 1;
    const delay = this.config.behavior.reconnectDelayMs || 15000;
    this.store.event('connect', `Reconnect ${this.reconnects} dalam ${Math.round(delay / 1000)} detik`);
    setTimeout(() => {
      if (!this.shuttingDown) this.start();
    }, delay);
  }

  haltControls() {
    if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null);
    if (this.bot && typeof this.bot.stopDigging === 'function') {
      try { this.bot.stopDigging(); } catch { /* abaikan */ }
    }
    if (this.bot) this.bot.clearControlStates();
  }

  // Stop membatalkan tugas aktif + antrean, menghentikan kontrol, lalu
  // menunggu wind-down. Mengembalikan promise hasil stop; pemanggil yang
  // tidak menunggu tetap aman karena tugas baru tidak akan overlap.
  stopCurrentTask(reason = 'stop') {
    this.goal = { type: 'idle' };
    this.haltControls();
    const stopped = this.tasks.stop(reason);
    this.currentTask = this.tasks.current;
    return stopped;
  }

  // Satu tugas aktif. Perintah baru menggantikan tugas lama secara
  // eksplisit: signal lama dibatalkan, kontrol dihentikan, dan tugas baru
  // hanya mulai setelah tugas lama benar-benar selesai (wind-down).
  // Mode 'reject' dipakai supervisor otomatis agar tidak menyela manual.
  async runTask(name, fn, options = {}) {
    return this.tasks.run(name, async (taskCtx) => {
      this.currentTask = { ...this.tasks.current, auto: Boolean(options.auto) };
      this.store.event('task', `Mulai ${name}`);
      try {
        const result = await fn(this.ctx(taskCtx));
        taskCtx.throwIfStopped();
        this.store.event('task', `Selesai ${name}`);
        return result;
      } finally {
        this.writeStatus();
      }
    }, { mode: options.mode || 'replace', meta: { auto: Boolean(options.auto) } });
  }

  status() {
    const bot = this.bot;
    const status = {
      connected: this.connected,
      username: bot ? bot.username : null,
      server: `Bedrock Realm: ${this.config.realm.name || this.config.realm.id || 'invite'}`,
      position: bot && bot.entity ? bot.entity.position : null,
      health: bot ? bot.health : null,
      food: bot ? bot.food : null,
      inventory: bot && this.connected ? skills.inventoryItems(bot) : [],
      players: bot && bot.players
        ? Object.values(bot.players).map((player) => ({
          username: player.username,
          position: player.entity ? player.entity.position : null,
        }))
        : [],
      goal: this.goal,
      entityPackets: this.entityTracker ? this.entityTracker.summary() : null,
      currentTask: this.tasks.current ? this.tasks.current.name : null,
      task: this.tasks.current,
      taskQueue: this.tasks.snapshot(),
      auto: { enabled: this.autoEnabled, ...this.autoState, cooldownUntil: undefined, huntCooldownUntil: undefined },
      memory: this.store.memory,
    };
    return status;
  }

  writeStatus() {
    return this.store.writeStatus(this.status());
  }

  reportError(error, username) {
    // Hasil dan error hanya dicatat ke log/relay; bot tidak membalas di chat game.
    this.store.event('error', username ? `${username}: ${error.message}` : error.message);
  }

  async handleChat(username, message, whisper = false) {
    const parsed = parseCommand(message);
    if (!parsed) return;
    const addressed = /^(hutao|nzey|bot)\b/i.test(message.trim()) || whisper;
    if (!addressed) return;
    if (!isOwner(username, this.config.owners)) {
      this.store.event('warning', `Perintah chat dari non-owner ${username} diabaikan tanpa balasan in-game.`);
      return;
    }
    const result = await this.execute(parsed, username);
    if (result) this.store.event('task', `Hasil perintah chat ${username}: ${String(result).slice(0, 240)}`);
  }

  async executeCommandText(text, source = 'bridge') {
    const parsed = parseCommand(text);
    if (!parsed) throw new Error('Perintah kosong');
    return this.execute(parsed, source);
  }

  async execute({ name, args }, source) {
    if (!['status', 'help', 'auto', 'stop'].includes(name)) this.manualHoldUntil = Date.now() + 60000;
    if (!this.connected && name !== 'status') throw new Error('Bot belum terhubung ke server.');
    switch (name) {
      case 'help':
        return 'Perintah: status, auto on|off|status, unstuck, sleep, setspawn [x y z], wake, gather wood [jenis] [jumlah]|stone|food|dirt [jumlah], plant oak [jumlah], scan, clear [radius], flatten [radius], craft <item> [jumlah], cook, protect x y z [radius], unprotect [x y z], protected, findchest, goto x y z, follow <nama>, come, stop, hunt [jumlah hewan], mine [jumlah], deposit, eat, sethome x y z, setoneblock x y z, setstorage x y z|near, build platform|storage|farm|house [x y z], surveyhouse, buildhouse [floor1|floor2|loft|terrace|garden|all], view [y], audit [fix], plan build <blueprint>';
      case 'status': {
        const status = this.writeStatus();
        return `HP ${status.health}/20, food ${status.food}/20, posisi ${status.position}, tugas ${status.currentTask || 'idle'}`;
      }
      case 'stop': {
        const stopped = await this.stopCurrentTask('stop');
        return stopped.stuck
          ? 'Stop diminta, tetapi tugas lama belum berhenti dalam batas wind-down; tugas baru ditahan sampai tugas lama selesai.'
          : 'Tugas dihentikan dan antrean dikosongkan.';
      }
      case 'unstuck': {
        this.goal = { type: 'unstuck' };
        const result = await this.runTask('unstuck', (ctx) => skills.unstuck(ctx));
        const pos = result.position;
        return `Unstuck ${result.freed ? 'berhasil' : 'belum berhasil'}: bergerak ${result.moved.toFixed(1)} blok, menggali ${result.dug} blok${result.dugNames.length ? ` (${[...new Set(result.dugNames)].join(', ')})` : ''}, posisi ${pos.x.toFixed(1)} ${pos.y.toFixed(1)} ${pos.z.toFixed(1)} (${result.reason}).${result.freed ? '' : ` Blok sekitar: ${(result.nearby || []).join('; ')}`}`;
      }
      case 'follow': {
        const target = args[0] || source;
        this.goal = { type: 'follow', target };
        await this.runTask(`follow ${target}`, (ctx) => skills.followPlayer(ctx, target));
        return `Follow ${target}.`;
      }
      case 'goto': {
        const coords = parseCoords(args);
        if (!coords) throw new Error('Format: goto x y z');
        this.goal = { type: 'goto', target: coords };
        await this.runTask(`goto ${coords.x} ${coords.y} ${coords.z}`, (ctx) => (
          skills.gotoPosition(ctx, coords, 2)
        ));
        const pos = this.bot.entity ? this.bot.entity.position : null;
        return `Sampai di dekat ${coords.x} ${coords.y} ${coords.z}; posisi bot ${pos}.`;
      }
      case 'come': {
        const target = args[0] || source;
        const player = this.bot.players[target];
        if (!player || !player.entity) throw new Error(`Player ${target} tidak terlihat.`);
        await this.runTask(`come ${target}`, (ctx) => skills.gotoPosition(ctx, player.entity.position, 2));
        return 'Sampai.';
      }
      case 'scan': {
        const entities = skills.scanEntities(Object.values(this.bot.entities || {}), this.bot.entity.position, { limit: 30 });
        const huntable = entities.filter((e) => e.huntable);
        const fmt = (e) => `${e.name}${e.rawName && e.rawName !== e.name ? `(${e.rawName})` : ''} ${e.distance}m @${e.position.x},${e.position.y},${e.position.z}${e.kind ? ` kind=${e.kind}` : ''}${e.health !== null ? ` hp=${e.health}` : ''}${e.height !== null && e.height !== undefined ? ` h=${e.height}` : ''}${e.metadata && Object.keys(e.metadata).length ? ` meta=${JSON.stringify(e.metadata)}` : ''}`;
        const pkt = this.entityTracker ? this.entityTracker.summary() : null;
        const pktText = pkt ? ` Packet entity: add_entity=${pkt.add_entity} add_player=${pkt.add_player} add_item=${pkt.add_item_entity} remove=${pkt.remove_entity} tracked=${pkt.tracked}${pkt.lastAddEntityType ? ` terakhir=${pkt.lastAddEntityType}` : ''}.` : '';
        return `Scan: ${entities.length} entity terdeteksi, ${huntable.length} hewan buruan.${pktText} Terdekat: ${entities.slice(0, 15).map(fmt).join('; ') || 'tidak ada'}`;
      }
      case 'hunt': {
        const count = Math.max(1, Math.min(100, Number(args[0]) || 5));
        this.goal = { type: 'hunt', count };
        const result = await this.runTask(`hunt ${count}`, (ctx) => skills.huntAnimals(ctx, count));
        return `Berburu selesai: ${result.killed} hewan terbunuh, daging bertambah ${result.meat} (${result.reason}).`;
      }
      case 'auto': {
        const mode = (args[0] || 'status').toLowerCase();
        if (mode === 'on') { this.autoEnabled = true; this.store.event('auto', 'Supervisor otomatis diaktifkan'); }
        else if (mode === 'off') {
          this.autoEnabled = false;
          if (this.tasks.current && this.tasks.current.meta && this.tasks.current.meta.auto) await this.stopCurrentTask('auto off');
          this.store.event('auto', 'Supervisor otomatis dimatikan');
        } else if (mode !== 'status') throw new Error('Format: auto on|off|status');
        return `Auto ${this.autoEnabled ? 'on' : 'off'}; keputusan terakhir: ${this.autoState.lastDecision || '-'} (${this.autoState.lastReason || '-'})`;
      }
      case 'sleep':
      case 'setspawn': {
        const coords = parseCoords(args);
        this.goal = { type: 'sleep' };
        const result = await this.runTask('sleep/setspawn', (ctx) => skills.useBed(ctx, coords));
        return result.sleeping
          ? `Bot tidur di kasur ${result.position.x} ${result.position.y} ${result.position.z}; spawn point diatur.`
          : `Kasur ${result.position.x} ${result.position.y} ${result.position.z} diklik untuk mengatur spawn point${result.isNight ? '' : ' (siang hari, bot tidak tidur)'}${result.message ? `; pesan server: ${result.message}` : ''}.`;
      }
      case 'wake': {
        if (typeof this.bot.wake === 'function' && this.bot.isSleeping) await this.bot.wake();
        return 'Bot bangun.';
      }
      case 'gather': {
        const parsed = skills.parseGatherArgs(args);
        if (!parsed) throw new Error('Format: gather wood [oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak] [jumlah] | gather stone|food|dirt [jumlah]');
        this.goal = { type: 'gather', gatherType: parsed.type, woodType: parsed.woodType, count: parsed.count };
        const label = `gather ${parsed.type}${parsed.woodType ? ` ${parsed.woodType}` : ''} ${parsed.count}`;
        const result = await this.runTask(label, (ctx) => skills.gatherMaterials(ctx, parsed.type, parsed.count, parsed.woodType));
        if (parsed.type === 'dirt') {
          return `Gather dirt selesai: +${result.gained} dirt dari ${result.dug} blok ${JSON.stringify(result.byType)} pada ${result.homeDistance} blok dari home ${result.home.x} ${result.home.y} ${result.home.z}, posisi ${result.position.x.toFixed(1)} ${result.position.y.toFixed(1)} ${result.position.z.toFixed(1)} (${result.reason}).`;
        }
        return `Gather ${parsed.type}${parsed.woodType ? ` ${parsed.woodType}` : ''} selesai: +${result.gained} (${result.reason}).`;
      }
      case 'plant': {
        const parsed = skills.parsePlantArgs(args);
        this.goal = { type: 'plant', woodType: parsed.woodType, count: parsed.count };
        const result = await this.runTask(`plant ${parsed.woodType} ${parsed.count}`, (ctx) => skills.plantSaplings(ctx, parsed.woodType, parsed.count));
        const coords = result.planted.map((p) => `${p.x} ${p.y} ${p.z}`).join('; ');
        return `Plant ${parsed.woodType}: ${result.planted.length} sapling ditanam${coords ? ` di ${coords}` : ''} (${result.reason}).`;
      }
      case 'clear': {
        const radius = Math.max(8, Math.min(64, Number(args[0]) || 32));
        this.goal = { type: 'clear', radius };
        const result = await this.runTask(`clear ${radius}`, (ctx) => skills.clearBaseTrees(ctx, radius));
        return `Clear pohon halaman radius ${radius}: ${result.cleared} log ditebang ${JSON.stringify(result.byType)}, gagal ${result.failed}, posisi ${result.position.x.toFixed(1)} ${result.position.y.toFixed(1)} ${result.position.z.toFixed(1)}.`;
      }
      case 'flatten': {
        const parsed = skills.parseFlattenArgs(args);
        this.goal = { type: 'flatten', radius: parsed.radius };
        const result = await this.runTask(`flatten ${parsed.radius}`, (ctx) => skills.flattenBaseYard(ctx, parsed.radius));
        return `Flatten halaman radius ${result.radius} ke permukaan y${result.groundY} (kaki y${result.feetY}): diisi ${result.filled} blok ${JSON.stringify(result.filledBy)} dari stok dirt jauh (inventory awal ${result.fillStockStart} + chest ${result.fillStockWithdrawn}), digali ${result.dug} blok ${JSON.stringify(result.dugBy)} (drop dirt galian ${result.dugDirtNotCounted} tidak dihitung stok isian), gagal ${result.failed}, sisa isi ${result.remainingFill}, sisa gali ${result.remainingDig}, kolom dilewati ${result.skipped} (${result.reason}). Posisi ${result.position.x.toFixed(1)} ${result.position.y.toFixed(1)} ${result.position.z.toFixed(1)}.`;
      }
      case 'craft': {
        const item = (args[0] || '').toLowerCase();
        const count = Math.max(1, Math.min(256, Number(args[1]) || 1));
        if (!item) throw new Error('Format: craft <planks|stick|crafting_table|chest|furnace|torch|wooden_axe|stone_pickaxe|...> [jumlah]');
        const result = await this.runTask(`craft ${item} ${count}`, (ctx) => skills.craftItem(ctx, item, count));
        return `Craft ${result.item} x${result.crafted} selesai.`;
      }
      case 'cook': {
        const result = await this.runTask('cook', (ctx) => skills.cookMeat(ctx));
        return `Memasak: ${result.cooked} item matang (${result.reason}).`;
      }
      case 'protect': {
        const coords = parseCoords(args);
        if (!coords) throw new Error('Format: protect x y z [radius]');
        const radius = Math.max(1, Math.min(64, Number(args[3]) || 8));
        const zones = skills.ensureDefaultProtectedZones(this.store);
        zones.push({ ...coords, radius, label: 'manual' });
        this.store.setMemory('protectedZones', zones);
        return `Zona terlindungi ditambah di ${coords.x} ${coords.y} ${coords.z} radius ${radius}. Gather/build/mine menolak blok di zona ini.`;
      }
      case 'unprotect': {
        const coords = parseCoords(args);
        let zones = skills.ensureDefaultProtectedZones(this.store);
        if (coords) zones = zones.filter((z) => !(z.x === coords.x && z.y === coords.y && z.z === coords.z));
        else zones = zones.slice(0, -1);
        this.store.setMemory('protectedZones', zones);
        return `Zona terlindungi sekarang: ${zones.length}.`;
      }
      case 'protected': {
        const zones = skills.ensureDefaultProtectedZones(this.store);
        if (!zones.length) return 'Tidak ada zona terlindungi.';
        return `Zona terlindungi: ${zones.map((z) => `${z.x} ${z.y} ${z.z} r${z.radius}${z.label ? ` (${z.label})` : ''}`).join('; ')}`;
      }
      case 'rescue': {
        const coords=parseCoords(args); if(!coords) throw new Error('Format: rescue x y z');
        this.goal={type:'rescue',coords};
        const r=await this.runTask(`rescue ${coords.x} ${coords.y} ${coords.z}`,(ctx)=>skills.rescueUser(ctx,coords));
        return `Rescue samping selesai: gali ${r.dug} blok, gagal ${r.failed}, drop ${r.dropped.join(', ')||'tidak ada'}, posisi bot ${r.position.x.toFixed(1)} ${r.position.y.toFixed(1)} ${r.position.z.toFixed(1)}.`;
      }
      case 'climb': { const y=Number(args[0])||69; const r=await this.runTask(`climb ${y}`,(ctx)=>skills.climbOut(ctx,y)); return `Climb selesai gali ${r.dug}, gagal ${r.failed}, posisi ${r.position.x.toFixed(1)} ${r.position.y.toFixed(1)} ${r.position.z.toFixed(1)}.`; }
      case 'mine': {
        const count = Math.max(1, Math.min(10000, Number(args[0]) || this.config.behavior.mineBatch || 64));
        this.goal = { type: 'mine', count };
        const mined = await this.runTask(`mine ${count}`, (ctx) => skills.mineOneBlock(ctx, count));
        return `Mining selesai: ${mined} blok.`;
      }
      case 'deposit': {
        const category = ['food', 'items', 'all'].includes((args[0] || '').toLowerCase()) ? args[0].toLowerCase() : null;
        this.goal = { type: 'deposit', category };
        const deposited = await this.runTask(`deposit${category ? ` ${category}` : ''}`, (ctx) => skills.depositInventory(ctx, category));
        return `Deposit${category ? ` ${category}` : ''} selesai: ${deposited} item.`;
      }
      case 'ownchest': {
        const result = await this.runTask('ownchest', (ctx) => skills.ownChestDeposit(ctx));
        return `Chest bot di ${result.position.x} ${result.position.y} ${result.position.z}; deposit ${result.deposited} item ${JSON.stringify(result.before)}; sisa inventory ${JSON.stringify(result.remaining)}.`;
      }
      case 'eat': {
        const ate = await this.runTask('eat', (ctx) => skills.eatIfNeeded(ctx, true));
        return ate ? 'Sudah makan.' : 'Tidak ada makanan di inventory.';
      }
      case 'findchest': {
        this.goal = { type: 'findchest' };
        const found = await this.runTask('findchest', (ctx) => skills.findAndSetStorage(ctx, 32));
        if (!found) throw new Error('Tidak ada chest/barrel dalam radius 32 blok dari bot.');
        return `Storage diatur ke ${found.name} di ${found.x} ${found.y} ${found.z}. Deposit siap dipakai.`;
      }
      case 'sethome':
      case 'setoneblock':
      case 'setstorage': {
        if (name === 'setstorage' && (args[0] || '').toLowerCase() === 'near') {
          const found = await this.runTask('findchest', (ctx) => skills.findAndSetStorage(ctx, 32));
          if (!found) throw new Error('Tidak ada chest/barrel dalam radius 32 blok dari bot.');
          return `Storage diatur ke ${found.name} di ${found.x} ${found.y} ${found.z}. Deposit siap dipakai.`;
        }
        const coords = parseCoords(args);
        if (!coords) throw new Error(`Format: ${name} x y z`);
        const key = name === 'sethome' ? 'home' : name === 'setoneblock' ? 'oneBlock' : 'storage';
        this.store.setMemory(key, coords);
        return `${key} disimpan di ${coords.x} ${coords.y} ${coords.z}.`;
      }
      case 'build': {
        const blueprint = args[0];
        const platformOrigin = blueprint === 'platform' && this.store.memory.oneBlock
          ? { ...this.store.memory.oneBlock, y: this.store.memory.oneBlock.y + 1 }
          : null;
        const origin = parseCoords(args.slice(1)) || platformOrigin || this.store.memory.home;
        this.goal = { type: 'build', blueprint };
        const report = await this.runTask(`build ${blueprint}`, (ctx) => skills.buildBlueprint(ctx, blueprint, origin));
        return `Build ${blueprint}: ${JSON.stringify(report)}`;
      }
      case 'surveyhouse': {
        const result = await this.runTask('surveyhouse', (ctx) => skills.surveyHouseSite(ctx));
        return `Survei rumah: ${JSON.stringify(result)}`;
      }
      case 'buildhouse': {
        const phase = (args[0] || 'all').toLowerCase();
        this.goal = { type: 'buildhouse', phase };
        const report = await this.runTask(`buildhouse ${phase}`, (ctx) => skills.buildModernHouse(ctx, phase));
        return `Rumah modern ${phase}: ${JSON.stringify(report)}`;
      }
      case 'view': {
        const layer = args[0] !== undefined ? Number(args[0]) : null;
        this.goal = { type: 'view', layer };
        const result = await this.runTask(`view${layer !== null ? ` ${layer}` : ''}`,
          (ctx) => skills.viewHouse(ctx, Number.isFinite(layer) ? layer : null));
        return result.text;
      }
      case 'audit': {
        const fix = (args[0] || '').toLowerCase() === 'fix';
        this.goal = { type: 'audit', fix };
        if (fix) {
          const result = await this.runTask('audit fix', (ctx) => skills.fixHouseAudit(ctx));
          return result.text;
        }
        const result = await this.runTask('audit', (ctx) => skills.auditHouse(ctx));
        return result.text;
      }
      case 'teardownhouse': {
        const report = await this.runTask('teardownhouse', (ctx) => skills.teardownModernHouse(ctx));
        return `Bongkar rumah meleset: ${JSON.stringify(report)}`;
      }
      case 'gathersand': {
        const count = Math.max(1, Math.min(512, Number(args[0]) || 80));
        const result = await this.runTask(`gathersand ${count}`, (ctx) => skills.gatherSand(ctx, count));
        return `Gather pasir: +${result.gained} dari ${result.dug} blok (${result.reason}), posisi ${result.position.x.toFixed(1)} ${result.position.y.toFixed(1)} ${result.position.z.toFixed(1)}.`;
      }
      case 'smelt': {
        const item = (args[0] || 'sand').toLowerCase();
        const count = Math.max(1, Math.min(512, Number(args[1]) || 64));
        const result = await this.runTask(`smelt ${item} ${count}`, (ctx) => skills.smeltItem(ctx, item, count));
        return `Lebur ${result.input}: hasil ${result.produced} item.`;
      }
      case 'plan': {
        if (args[0] === 'build') this.goal = { type: 'build', blueprint: args[1], mineBatch: this.config.behavior.mineBatch };
        else if (args[0] === 'mine') this.goal = { type: 'mine', count: Number(args[1]) || 64 };
        else throw new Error('Format plan: plan build <blueprint> atau plan mine <jumlah>');
        return this.runPlannedGoal();
      }
      default:
        throw new Error(`Perintah tidak dikenal: ${name}. Ketik hutao help.`);
    }
  }

  startWatchdog() {
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(() => {
      this.watchdogTick().catch((e) => this.store.event('warning', `Watchdog unstuck gagal: ${e.message}`));
    }, 5000);
    if (this.watchdogTimer.unref) this.watchdogTimer.unref();
  }

  async watchdogTick() {
    if (!this.connected || !this.bot || !this.bot.entity || this.shuttingDown || this.watchdogRunning) return;
    const task = this.currentTask;
    if (!task || task.name === 'unstuck' || !skills.isMovementTask(task.name)) {
      this.watchdogSample = null;
      return;
    }
    const now = Date.now();
    const position = this.bot.entity.position;
    if (!this.watchdogSample || this.watchdogSample.taskName !== task.name) {
      this.watchdogSample = {
        taskName: task.name,
        startedAt: now,
        startPosition: { x: position.x, y: position.y, z: position.z },
      };
      return;
    }
    const stuck = skills.isStuckMovement({
      taskName: task.name,
      startedAt: this.watchdogSample.startedAt,
      now,
      startPosition: this.watchdogSample.startPosition,
      position,
      thresholdMs: 30000,
      minDistance: 0.5,
    });
    if (!stuck) {
      // Bot masih bergerak; segarkan sampel agar jendela pengamatan bergeser.
      if (Math.hypot(
        position.x - this.watchdogSample.startPosition.x,
        position.y - this.watchdogSample.startPosition.y,
        position.z - this.watchdogSample.startPosition.z,
      ) >= 0.5) {
        this.watchdogSample = {
          taskName: task.name,
          startedAt: now,
          startPosition: { x: position.x, y: position.y, z: position.z },
        };
      }
      return;
    }
    this.watchdogRunning = true;
    this.watchdogSample = null;
    this.store.event('warning', `Bot tidak bergerak 30 detik saat tugas ${task.name} di ${position}; menjalankan unstuck otomatis`);
    try {
      const result = await this.runTask('unstuck', (ctx) => skills.unstuck(ctx));
      this.store.event('task', `Unstuck otomatis ${result.freed ? 'berhasil' : 'belum berhasil'} di ${result.position.x.toFixed(1)} ${result.position.y.toFixed(1)} ${result.position.z.toFixed(1)}`);
    } finally {
      this.watchdogRunning = false;
      this.writeStatus();
    }
  }

  startAutoLoop() {
    if (this.autoTimer) return;
    this.autoTimer = setInterval(() => { this.autoTick().catch((e) => this.store.event('auto', `Error auto: ${e.message}`)); }, 5000);
    if (this.autoTimer.unref) this.autoTimer.unref();
  }

  async autoTick() {
    if (!this.autoEnabled || !this.connected || this.autoRunning || this.currentTask || this.shuttingDown) return;
    if (this.bot.isSleeping) return;
    const now = Date.now();
    if (now < this.autoState.cooldownUntil) return;
    // Storage belum diatur: cari chest/barrel terdekat sekali-sekali dan
    // simpan sebagai storage tanpa berpindah tempat.
    if (!this.store.memory.storage && now >= this.storageSearchAt) {
      this.storageSearchAt = now + 60000;
      try {
        const found = skills.findAndSetStorage(this.ctx({}), 32);
        const resolved = found && typeof found.then === 'function' ? await found : found;
        if (resolved) this.store.event('auto', `Storage otomatis diatur ke ${resolved.name} di ${resolved.x} ${resolved.y} ${resolved.z}`);
      } catch { /* pencarian storage bersifat opsional */ }
    }
    const ownerName = (this.config.owners || [])[0];
    const owner = ownerName && this.bot.players ? this.bot.players[ownerName] : null;
    const ownerVisible = Boolean(owner && owner.entity);
    const ownerDistance = ownerVisible ? this.bot.entity.position.distanceTo(owner.entity.position) : null;
    const items = skills.inventoryItems(this.bot);
    const timeOfDay = this.bot.time ? this.bot.time.timeOfDay : 0;
    const nightKey = this.bot.time ? Math.floor((this.bot.time.age || 0) / 24000) : null;
    const decision = decideAutoTask({
      health: this.bot.health, food: this.bot.food,
      hostileNearby: Boolean(skills.hostileNearby(this.bot, 7)),
      hasFood: items.some((i) => i.food),
      isNight: timeOfDay >= 12541 && timeOfDay <= 23458,
      bedKnown: Boolean(this.store.memory.spawnBed),
      sleepAttemptedTonight: this.autoState.sleepNight === nightKey,
      storage: this.store.memory.storage,
      usedSlots: items.length,
      gatherResults: skills.gatherResultCount(items),
      rawMeat: skills.rawMeatCount(items),
      nearBase: Boolean((this.store.memory.home || this.store.memory.storage)
        && this.bot.entity.position.distanceTo(this.store.memory.home || this.store.memory.storage) <= 32),
      missingTools: skills.missingTools(this.bot.inventory.items()),
      depositAt: this.config.behavior.inventoryDepositAt,
      huntOnCooldown: now < this.autoState.huntCooldownUntil,
      ownerVisible, ownerDistance,
    });
    if (!this.tasks.current) await skills.equipArmor(this.ctx({})).catch(() => {});
    const emergency = ['retreat', 'eat'].includes(decision.type);
    if (!emergency && now < this.manualHoldUntil) return;
    if (decision.type !== this.autoState.lastDecision || decision.reason !== this.autoState.lastReason) {
      this.store.event('auto', `Keputusan: ${decision.type} - ${decision.reason}`);
    }
    this.autoState.lastDecision = decision.type;
    this.autoState.lastReason = decision.reason;
    if (['idle', 'stay'].includes(decision.type)) { this.autoState.cooldownUntil = now + 15000; return; }
    this.autoRunning = true;
    const autoRun = (name, fn) => this.runTask(name, fn, { auto: true, mode: 'reject' });
    try {
        if (decision.type === 'retreat') await autoRun('auto retreat', async (ctx) => { await skills.retreatHome(ctx).catch(() => {}); await skills.eatIfNeeded(ctx, true); });
        else if (decision.type === 'eat') await autoRun('auto eat', (ctx) => skills.eatIfNeeded(ctx, true));
        else if (decision.type === 'sleep') { this.autoState.sleepNight = nightKey; await autoRun('auto sleep', (ctx) => skills.useBed(ctx, this.store.memory.spawnBed)); }
        else if (decision.type === 'deposit') {
          await autoRun('auto deposit', (ctx) => skills.depositInventory(ctx));
          if (ownerVisible) await autoRun('auto follow owner', (ctx) => skills.followPlayer(ctx, ownerName)).catch(() => {});
          else if (this.store.memory.home) await autoRun('auto return home', (ctx) => skills.gotoPosition(ctx, this.store.memory.home, 2)).catch(() => {});
        }
        else if (decision.type === 'cook') await autoRun('auto cook', (ctx) => skills.cookMeat(ctx));
        else if (decision.type === 'craft-tools') await autoRun('auto craft tools', (ctx) => skills.ensureTools(ctx));
        else if (decision.type === 'hunt') {
          this.autoState.huntCooldownUntil = now + 5 * 60 * 1000;
          await autoRun('auto hunt 3', (ctx) => skills.huntAnimals(ctx, 3));
          if (ownerVisible) await autoRun('auto follow owner', (ctx) => skills.followPlayer(ctx, ownerName)).catch(() => {});
          else if (this.store.memory.home) await autoRun('auto return home', (ctx) => skills.gotoPosition(ctx, this.store.memory.home, 2)).catch(() => {});
        } else if (decision.type === 'follow' && ownerVisible) {
          await autoRun('auto follow owner', (ctx) => skills.followPlayer(ctx, ownerName));
        }
    } catch (error) {
      this.store.event('auto', `Tugas auto gagal: ${error.message}`);
    } finally {
      this.autoRunning = false;
      this.autoState.cooldownUntil = Date.now() + 20000;
      this.writeStatus();
    }
  }

  async runPlannedGoal() {
    const state = {
      health: this.bot.health,
      food: this.bot.food,
      inventory: skills.inventoryItems(this.bot),
      storage: this.store.memory.storage,
      hostileNearby: Boolean(skills.hostileNearby(this.bot, 7)),
    };
    const next = decideNextTask(state, {
      ...this.goal,
      inventoryDepositAt: this.config.behavior.inventoryDepositAt,
    });
    this.store.event('planner', `${next.type}: ${next.reason}`);
    if (next.type === 'mine') {
      const mined = await this.runTask(`planned mine ${next.count}`, (ctx) => skills.mineOneBlock(ctx, next.count));
      return `${next.reason}. Mining ${mined} blok; jalankan plan lagi untuk langkah berikutnya.`;
    }
    if (next.type === 'build') {
      const origin = next.blueprint === 'platform' && this.store.memory.oneBlock
        ? { ...this.store.memory.oneBlock, y: this.store.memory.oneBlock.y + 1 }
        : this.store.memory.home;
      const report = await this.runTask(`planned build ${next.blueprint}`, (ctx) => (
        skills.buildBlueprint(ctx, next.blueprint, origin)
      ));
      return `${next.reason}. Hasil: ${JSON.stringify(report)}`;
    }
    if (next.type === 'deposit') {
      const deposited = await this.runTask('planned deposit', (ctx) => skills.depositInventory(ctx));
      return `${next.reason}. Deposit ${deposited} item.`;
    }
    if (next.type === 'eat') {
      await this.runTask('planned eat', (ctx) => skills.eatIfNeeded(ctx, true));
      return next.reason;
    }
    if (next.type === 'retreat') {
      await this.runTask('retreat', (ctx) => skills.retreatHome(ctx));
      return next.reason;
    }
    return next.reason;
  }

  shutdown() {
    this.shuttingDown = true;
    this.stopCurrentTask();
    if (this.bot) this.bot.quit('Agent dimatikan');
  }
}

module.exports = { OneBlockAgent };

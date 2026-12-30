'use strict';

// Aksi satu sel (dig/place) yang terverifikasi untuk bot build.
//
// Aturan inti modul ini:
// - Equip selalu diverifikasi lewat bot.heldItem sebelum dig/place.
// - Hasil dig/place adalah objek status, bukan boolean. Sukses (ok:true)
//   hanya bila blockAt sesudah aksi membuktikan blok hilang/berubah (dig)
//   atau nama + properties sesuai target (place).
// - Retry tidak mengulang pukulan/penempatan yang sama persis: retry dig
//   hanya bila titik berdiri atau tool berubah, retry place hanya dengan
//   kombinasi muka referensi + titik berdiri yang belum pernah ditolak.
//
// ctx yang dipakai: { bot, shouldStop?, signal?, sleep?, gotoStand?,
// isProtected? }. gotoStand dipanggil sebagai gotoStand(stand, info)
// dengan stand Vec3 dan info { ctx, target, attempt, purpose }.
// sleep(ms) dapat di-inject lewat ctx.sleep atau opts.sleep untuk test;
// timeout dig/place tetap memakai timer asli agar sleep instan di test
// tidak memicu timeout palsu.

let Vec3;
try {
  ({ Vec3 } = require('vec3'));
} catch {
  // Fallback kecil supaya modul dan test tetap jalan sebelum node_modules
  // terpasang. Di lingkungan bot, vec3 asli yang dipakai.
  Vec3 = class Vec3 {
    constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
    offset(dx, dy, dz) { return new Vec3(this.x + dx, this.y + dy, this.z + dz); }
    plus(other) { return this.offset(other.x, other.y, other.z); }
    minus(other) { return this.offset(-other.x, -other.y, -other.z); }
    scaled(factor) { return new Vec3(this.x * factor, this.y * factor, this.z * factor); }
    clone() { return new Vec3(this.x, this.y, this.z); }
    equals(other) { return Boolean(other) && this.x === other.x && this.y === other.y && this.z === other.z; }
    distanceTo(other) { return Math.hypot(this.x - other.x, this.y - other.y, this.z - other.z); }
    floored() { return new Vec3(Math.floor(this.x), Math.floor(this.y), Math.floor(this.z)); }
    toString() { return `(${this.x}, ${this.y}, ${this.z})`; }
  };
}

class CellActionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = this.constructor.name.replace(/Error$/, '');
    this.code = code;
  }
}
class NoItemError extends CellActionError {
  constructor(message) { super(message, 'NO_ITEM'); }
}
class EquipMismatchError extends CellActionError {
  constructor(message, cause) {
    super(message, 'EQUIP_MISMATCH');
    if (cause) this.cause = cause;
  }
}
class StoppedError extends CellActionError {
  constructor(message = 'Aksi dihentikan') { super(message, 'STOPPED'); }
}

// ---- Util posisi/nama ----

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

function toVec3(pos) {
  if (!pos) return null;
  const x = Math.floor(pos.x); const y = Math.floor(pos.y); const z = Math.floor(pos.z);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return new Vec3(x, y, z);
}

function posKey(pos) { return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`; }
function plainPos(pos) { return pos ? { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) } : null; }

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
function isAirName(name) { return AIR_NAMES.has(normalizeName(name)); }

// Blok yang bisa ditimpa penempatan blok lain tanpa digali dulu.
const REPLACEABLE_NAMES = new Set([
  'air', 'cave_air', 'void_air', 'water', 'lava', 'short_grass', 'tall_grass',
  'grass', 'fern', 'large_fern', 'dead_bush', 'snow_layer', 'seagrass',
  'tall_seagrass', 'kelp', 'kelp_plant', 'fire', 'soul_fire', 'vine',
  'glow_lichen', 'sculk_vein', 'hanging_roots', 'nether_sprouts',
  'crimson_roots', 'warped_roots', 'structure_void', 'light',
]);
function isReplaceableName(name) { return REPLACEABLE_NAMES.has(normalizeName(name)); }

const UNBREAKABLE_NAMES = new Set([
  'bedrock', 'barrier', 'command_block', 'chain_command_block',
  'repeating_command_block', 'structure_block', 'jigsaw', 'end_portal',
  'end_portal_frame', 'end_gateway', 'reinforced_deepslate',
]);

function inventoryItems(bot) {
  if (!bot) return [];
  if (bot.inventory && typeof bot.inventory.items === 'function') return bot.inventory.items() || [];
  if (bot.inventory && Array.isArray(bot.inventory.items)) return bot.inventory.items;
  if (Array.isArray(bot.inventory)) return bot.inventory;
  if (Array.isArray(bot.items)) return bot.items;
  return [];
}

function heldItemOf(bot) {
  if (!bot) return null;
  if ('heldItem' in bot) return bot.heldItem || null;
  return (bot.entity && bot.entity.heldItem) || null;
}

function botPosition(bot) {
  if (!bot) return null;
  const pos = (bot.entity && bot.entity.position) || bot.position || null;
  return pos && Number.isFinite(pos.x) ? pos : null;
}

function isStopped(ctx, opts = {}) {
  if (opts.signal && opts.signal.aborted) return true;
  if (ctx && ctx.signal && ctx.signal.aborted) return true;
  const check = (value) => (typeof value === 'function' ? value() === true : value === true);
  if (check(opts.shouldStop)) return true;
  if (ctx && check(ctx.shouldStop)) return true;
  return false;
}

function sleepOf(ctx, opts = {}) {
  if (typeof opts.sleep === 'function') return opts.sleep;
  if (ctx && typeof ctx.sleep === 'function') return ctx.sleep;
  return (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function sleepChecked(ctx, opts, ms) {
  if (!(ms > 0)) return;
  const sleep = sleepOf(ctx, opts);
  const signal = opts.signal || (ctx && ctx.signal);
  if (signal && typeof signal.addEventListener === 'function') {
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve('aborted');
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([Promise.resolve(sleep(ms)), aborted]);
    } finally {
      if (typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    }
  } else {
    await sleep(ms);
  }
}

// Race promise dengan timeout asli dan AbortSignal. Timer selalu dibersihkan
// supaya proses test tidak tertahan.
function withTimeout(promise, ms, label, signal) {
  if (!(ms > 0) && !signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = ms > 0 ? setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      const error = new Error(`${label} timeout setelah ${ms}ms`);
      error.name = 'Timeout';
      error.code = 'TIMEOUT';
      reject(error);
    }, ms) : null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new StoppedError(`${label} dihentikan`));
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve(promise).then(
      (value) => { if (!settled) { settled = true; cleanup(); resolve(value); } },
      (error) => { if (!settled) { settled = true; cleanup(); reject(error); } },
    );
  });
}

function protectedCheck(ctx, opts, pos, block) {
  const candidates = [opts.isProtected, opts.protected, ctx && ctx.isProtected];
  for (const candidate of candidates) {
    if (typeof candidate === 'function' && candidate(pos, block)) return true;
    if (candidate === true) return true;
  }
  return false;
}

// ---- Pemilihan tool ----

// Urutan tier: stone di atas golden (harvest level golden setara wooden,
// walau lebih cepat), sesuai aturan build lokal.
const TOOL_TIERS = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden'];
const WOOD_PREFIXES = [
  'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove',
  'cherry', 'pale_oak', 'crimson', 'warped', 'bamboo',
];

const HAND_NAMES = new Set([
  'torch', 'wall_torch', 'redstone_torch', 'redstone_wall_torch', 'lever',
  'tripwire', 'tripwire_hook', 'string', 'redstone_wire', 'repeater',
  'comparator', 'daylight_detector', 'flower_pot', 'lily_pad', 'kelp',
  'kelp_plant', 'seagrass', 'tall_seagrass', 'sugar_cane', 'dead_bush',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'seagrass',
  'wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart', 'cocoa_beans',
  'sweet_berry_bush', 'cave_vines', 'cave_vines_plant', 'twisting_vines',
  'twisting_vines_plant', 'weeping_vines', 'weeping_vines_plant',
  'glow_berries', 'spore_blossom', 'big_dripleaf', 'small_dripleaf',
  'azalea', 'flowering_azalea', 'nether_sprouts', 'crimson_roots',
  'warped_roots', 'bamboo_sapling', 'chorus_flower', 'fire', 'soul_fire',
  'snow_layer', 'powder_snow',
]);
const SHEARS_NAMES = new Set(['cobweb', 'web', 'vine', 'glow_lichen', 'hanging_roots']);
const HOE_NAMES = new Set([
  'sculk', 'sculk_catalyst', 'sculk_sensor', 'sculk_shrieker', 'sculk_vein',
  'moss_block', 'moss_carpet', 'hay_block', 'sponge', 'wet_sponge',
  'nether_wart_block', 'warped_wart_block', 'shroomlight', 'dried_kelp_block',
  'target', 'sculk_sensor',
]);
const SHOVEL_NAMES = new Set([
  'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'podzol', 'mycelium',
  'dirt_path', 'farmland', 'sand', 'red_sand', 'gravel', 'clay', 'snow',
  'snow_block', 'soul_sand', 'soul_soil', 'mud', 'muddy_mangrove_roots',
  'suspicious_sand', 'suspicious_gravel',
]);

// Jenis tool untuk sebuah blok, urut dari yang paling tepat. Array kosong
// berarti blok memang digali tangan kosong (torch, sapling, tanaman, ...).
function toolKindsForBlock(blockName) {
  const name = normalizeName(typeof blockName === 'string' ? blockName : blockName && blockName.name);
  if (!name || isAirName(name)) return [];
  if (HAND_NAMES.has(name)) return [];
  if (/_sapling$/.test(name) || /_propagule$/.test(name)) return [];
  if (/(^|_)(flower|tulip|daisy|orchid|allium|poppy|dandelion|sunflower|lilac|peony|rose_bush|pitcher_plant|torchflower)$/.test(name)) return [];
  if (/_mushroom$/.test(name) && !/_mushroom_block$/.test(name)) return [];
  if (/_candle$/.test(name) || name === 'candle') return [];

  if (/_leaves$/.test(name) || name === 'leaves') return ['shears', 'hoe'];
  if (SHEARS_NAMES.has(name)) return name === 'cobweb' || name === 'web' ? ['shears', 'sword'] : ['shears'];
  if (/_wool$/.test(name) || /_carpet$/.test(name)) return ['shears'];
  if (HOE_NAMES.has(name)) return ['hoe'];
  if (SHOVEL_NAMES.has(name) || /_concrete_powder$/.test(name)) return ['shovel'];

  // Slab/stairs/fence/door/button: material menentukan axe atau pickaxe.
  const woodPrefix = WOOD_PREFIXES.find((prefix) => name.startsWith(`${prefix}_`));
  if (/(_slab|_stairs|_fence|_fence_gate|_door|_trapdoor|_button|_pressure_plate)$/.test(name)) {
    return [woodPrefix ? 'axe' : 'pickaxe'];
  }
  if (/(_planks|_log|_wood|_stem|_hyphae)$/.test(name)) return ['axe'];
  if (/^(stripped_)?[a-z_]+_(log|wood|stem|hyphae)$/.test(name)) return ['axe'];
  if ([
    'bamboo_block', 'stripped_bamboo_block', 'bamboo', 'pumpkin', 'carved_pumpkin',
    'jack_o_lantern', 'melon', 'chest', 'trapped_chest', 'barrel', 'crafting_table',
    'bookshelf', 'chiseled_bookshelf', 'ladder', 'composter', 'lectern', 'note_block',
    'jukebox', 'campfire', 'soul_campfire', 'beehive', 'bee_nest', 'chorus_plant',
    'mangrove_roots', 'cactus', 'cocoa', 'loom', 'cartography_table', 'fletching_table',
    'smithing_table', 'grindstone',
  ].includes(name)) return ['axe'];
  if (/_sign$/.test(name) || /_hanging_sign$/.test(name) || /_banner$/.test(name)
    || /_bed$/.test(name) || name === 'bed' || /_mushroom_block$/.test(name)) return ['axe'];

  // Pickaxe: batu, ore, logam, kaca, es, dan blok keras lain. Glass masuk
  // pickaxe sebagai tool materialnya, walau tidak wajib untuk memanen.
  if (/(glass|glass_pane)$/.test(name) || name === 'glass' || name === 'tinted_glass') return ['pickaxe'];
  if (/(^|_)(stone|cobblestone|deepslate|andesite|diorite|granite|tuff|calcite|dripstone|basalt|blackstone|netherrack|obsidian|bedrock|quartz|prismarine|purpur|sandstone|terracotta|concrete|brick|bricks|amethyst|magma_block|end_stone|glowstone|sea_lantern|packed_mud|mud_bricks)$/.test(name)) return ['pickaxe'];
  if (/_ore$/.test(name) || name === 'ancient_debris' || name === 'gilded_blackstone') return ['pickaxe'];
  if (/(stone|cobble|deepslate|andesite|diorite|granite|tuff|basalt|blackstone|netherrack|obsidian|quartz|prismarine|purpur|sandstone|terracotta|concrete|brick|amethyst|dripstone|calcite)/.test(name)) return ['pickaxe'];
  if ([
    'ice', 'packed_ice', 'blue_ice', 'frosted_ice', 'anvil', 'chipped_anvil',
    'damaged_anvil', 'furnace', 'blast_furnace', 'smoker', 'hopper', 'dispenser',
    'dropper', 'brewing_stand', 'enchanting_table', 'ender_chest', 'iron_bars',
    'chain', 'lantern', 'soul_lantern', 'cauldron', 'bell', 'stonecutter',
    'lodestone', 'respawn_anchor', 'crying_obsidian', 'reinforced_deepslate',
    'lightning_rod', 'redstone_lamp', 'iron_door', 'iron_trapdoor', 'shulker_box',
    'end_portal_frame', 'conduit', 'beacon', 'dragon_egg', 'spawner',
    'trial_spawner', 'vault', 'heavy_core', 'copper_block', 'raw_iron_block',
    'raw_copper_block', 'raw_gold_block',
  ].includes(name) || /_shulker_box$/.test(name) || /_block$/.test(name)) return ['pickaxe'];

  return [];
}

// Blok yang hasil panennya hilang bila digali tanpa tool yang benar.
// Kayu/tanah/daun tetap drop dengan tangan, jadi tidak wajib tool.
const NO_HARVEST_TOOL_NAMES = new Set([
  'glass', 'tinted_glass', 'ice', 'packed_ice', 'blue_ice', 'frosted_ice',
  'glowstone',
]);
function requiresToolForBlock(block) {
  const name = normalizeName(typeof block === 'string' ? block : block && block.name);
  if (!name || isAirName(name)) return false;
  if (block && typeof block === 'object' && block.harvestTools
    && typeof block.harvestTools === 'object') {
    return Object.keys(block.harvestTools).length > 0;
  }
  if (name === 'cobweb' || name === 'web') return true;
  if (NO_HARVEST_TOOL_NAMES.has(name) || /glass(_pane)?$/.test(name)) return false;
  return toolKindsForBlock(name)[0] === 'pickaxe';
}

function itemNameOf(item) {
  return normalizeName(typeof item === 'string' ? item : item && item.name);
}

function usableItem(item) {
  if (!item) return false;
  if (typeof item === 'object') {
    if (item.count !== undefined && !(item.count > 0)) return false;
    if (Number.isFinite(item.maxDurability) && Number.isFinite(item.durabilityUsed)
      && item.durabilityUsed >= item.maxDurability) return false;
  }
  return Boolean(itemNameOf(item));
}

function durabilityLeft(item) {
  if (item && Number.isFinite(item.maxDurability) && Number.isFinite(item.durabilityUsed)) {
    return item.maxDurability - item.durabilityUsed;
  }
  return Infinity;
}

// Semua tool yang cocok, urut jenis terbaik lalu tier terbaik. Dipakai
// chooseToolForBlock dan retry dig dengan tool yang berubah.
function rankedToolsForBlock(block, items) {
  const kinds = toolKindsForBlock(block);
  if (!kinds.length) return [];
  const list = (items || []).filter(usableItem);
  // Bila registry blok memberi harvestTools, tool di luar daftar itu tidak
  // dapat memanen; saring bila item membawa type id yang cocok.
  let pool = list;
  if (block && typeof block === 'object' && block.harvestTools
    && typeof block.harvestTools === 'object' && Object.keys(block.harvestTools).length) {
    const harvestIds = new Set(Object.keys(block.harvestTools).map(String));
    const matching = list.filter((item) => item && item.type !== undefined && harvestIds.has(String(item.type)));
    if (matching.length) pool = matching;
  }
  const ranked = [];
  for (const kind of kinds) {
    if (kind === 'shears') {
      const shears = pool.filter((item) => itemNameOf(item) === 'shears')
        .sort((a, b) => durabilityLeft(b) - durabilityLeft(a));
      ranked.push(...shears);
      continue;
    }
    for (const tier of TOOL_TIERS) {
      const names = new Set([`${tier}_${kind}`]);
      if (tier === 'golden') names.add(`gold_${kind}`);
      const found = pool.filter((item) => names.has(itemNameOf(item)))
        .sort((a, b) => durabilityLeft(b) - durabilityLeft(a));
      ranked.push(...found);
    }
  }
  return ranked;
}

function chooseToolForBlock(blockName, items) {
  return rankedToolsForBlock(blockName, items)[0] || null;
}

// ---- Equip terverifikasi ----

function selectorMatcher(selector) {
  if (typeof selector === 'function') {
    return { test: (item) => Boolean(item) && Boolean(selector(item)), label: 'item sesuai predicate' };
  }
  const names = (Array.isArray(selector) ? selector : [selector])
    .map((entry) => itemNameOf(entry)).filter(Boolean);
  const nameSet = new Set(names);
  return {
    test: (item) => Boolean(item) && nameSet.has(itemNameOf(item)),
    label: names.join('/') || 'item',
  };
}

// Equip item lalu buktikan bot.heldItem benar-benar item itu.
// selector: nama item, array nama alternatif, item, atau predicate(item).
// require (bawaan true): item tidak ada di inventory -> throw NoItem.
// require:false -> return null bila item tidak ada. Equip yang selesai
// tetapi heldItem tidak cocok selalu throw EquipMismatch.
async function equipVerified(ctx, selector, opts = {}) {
  const bot = ctx && ctx.bot;
  if (!bot) throw new NoItemError('Bot tidak tersedia untuk equip');
  if (isStopped(ctx, opts)) throw new StoppedError('Equip dihentikan');
  const require = opts.require !== false;
  const matcher = selectorMatcher(selector);

  const alreadyHeld = heldItemOf(bot);
  if (matcher.test(alreadyHeld)) return alreadyHeld;

  const item = inventoryItems(bot).find((entry) => usableItem(entry) && matcher.test(entry));
  if (!item) {
    if (require) throw new NoItemError(`Item ${matcher.label} tidak ada di inventory`);
    return null;
  }
  if (typeof bot.equip !== 'function') {
    throw new EquipMismatchError(`Bot tidak punya equip untuk ${matcher.label}`);
  }
  let equipError = null;
  try {
    await bot.equip(item, opts.slot || 'hand');
  } catch (error) {
    equipError = error;
  }
  const held = heldItemOf(bot);
  if (matcher.test(held)) return held;
  const heldLabel = held ? itemNameOf(held) : 'tangan kosong';
  throw new EquipMismatchError(
    `Equip ${matcher.label} gagal terverifikasi: heldItem ${heldLabel}`
    + (equipError ? ` (${equipError.message})` : ''),
    equipError || undefined,
  );
}

// ---- Dig satu sel ----

function eyeDistance(bot, pos) {
  const feet = botPosition(bot);
  if (!feet) return null;
  return Math.hypot(feet.x - (pos.x + 0.5), (feet.y + 1.62) - (pos.y + 0.5), feet.z - (pos.z + 0.5));
}

// Gali satu sel dengan tool yang benar dan verifikasi blok hilang/berubah.
//
// opts: requireTool (bawaan: true hanya untuk blok yang panennya butuh
// tool), allowHand, isProtected/protected, timeoutMs, maxAttempts/retries,
// stands/standCandidates, gotoStand, toolAlternatives, reach,
// verifyDelayMs, sleep, signal, shouldStop.
// Retry (maxAttempts > 1) hanya berjalan bila ada titik berdiri berikutnya
// atau tool alternatif; mengulang posisi + tool yang sama tidak dilakukan.
// Hasil: { ok, status, position, name, after, tool, attempts, reason? }
// status: dug | already-air | protected | unbreakable | no-tool |
// equip-mismatch | unreachable | timeout | unverified | unknown |
// stopped | error.
async function digCell(ctx, posInput, opts = {}) {
  const bot = ctx && ctx.bot;
  const pos = toVec3(posInput);
  const base = { ok: false, position: plainPos(pos), name: null, after: null, tool: null, attempts: 0 };
  if (!bot || !pos) return { ...base, status: 'error', reason: 'bot atau posisi tidak valid' };
  if (typeof bot.blockAt !== 'function') return { ...base, status: 'unknown', reason: 'bot.blockAt tidak tersedia' };

  const maxAttempts = Math.max(1, Math.floor(
    opts.maxAttempts ?? (opts.retries !== undefined ? opts.retries + 1 : 1),
  ));
  const stands = (opts.stands || opts.standCandidates || []).map(toVec3).filter(Boolean);
  const gotoStand = opts.gotoStand || (ctx && ctx.gotoStand);
  const reach = opts.reach ?? 5;
  const timeoutMs = opts.timeoutMs ?? opts.digTimeoutMs ?? 15000;
  const verifyDelayMs = opts.verifyDelayMs ?? 150;
  const signal = opts.signal || (ctx && ctx.signal);

  let standIndex = -1;
  let toolIndex = 0;
  let lastFailure = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (isStopped(ctx, opts)) {
      return { ...base, status: 'stopped', attempts: base.attempts, reason: 'dihentikan sebelum dig' };
    }
    const block = bot.blockAt(pos);
    if (!block) return { ...base, status: 'unknown', reason: 'sel belum termuat (blockAt null)' };
    base.name = normalizeName(block.name);
    if (isAirName(block.name)) {
      return { ...base, ok: true, status: 'already-air', after: base.name };
    }
    if (protectedCheck(ctx, opts, pos, block)) {
      return { ...base, status: 'protected', reason: `${base.name} di zona terlindungi` };
    }
    if (UNBREAKABLE_NAMES.has(base.name)) {
      return { ...base, status: 'unbreakable', reason: `${base.name} tidak bisa digali` };
    }

    // Titik berdiri: attempt pertama memakai stands[0] bila diberikan,
    // retry memakai stand berikutnya. Tanpa gotoStand, bot harus sudah
    // dalam jangkauan.
    let movedToStand = false;
    if (attempt === 1 && stands.length && gotoStand) {
      standIndex = 0;
      try {
        await gotoStand(stands[0], { ctx, target: pos, attempt, purpose: 'dig' });
        movedToStand = true;
      } catch (error) {
        return { ...base, status: 'unreachable', reason: `gagal ke titik berdiri: ${error.message}`, error };
      }
    } else if (attempt > 1 && lastFailure && lastFailure.needsChange) {
      // Retry hanya dengan perubahan nyata: stand berikutnya atau tool lain.
      if (stands.length && gotoStand && standIndex + 1 < stands.length) {
        standIndex += 1;
        try {
          await gotoStand(stands[standIndex], { ctx, target: pos, attempt, purpose: 'dig' });
          movedToStand = true;
        } catch (error) {
          lastFailure = { status: 'unreachable', reason: `gagal ke titik berdiri: ${error.message}`, error, needsChange: true };
          continue;
        }
      } else if (lastFailure.hasToolAlternative) {
        toolIndex += 1;
      } else {
        break;
      }
    }
    if (isStopped(ctx, opts)) {
      return { ...base, status: 'stopped', attempts: base.attempts, reason: 'dihentikan sebelum dig' };
    }
    const distance = eyeDistance(bot, pos);
    if (distance !== null && distance > reach && !movedToStand) {
      return {
        ...base, status: 'unreachable',
        reason: `target ${distance.toFixed(1)} blok dari mata bot, jangkauan ${reach}`,
      };
    }
    if (distance !== null && distance > reach && movedToStand) {
      lastFailure = { status: 'unreachable', reason: `titik berdiri masih ${distance.toFixed(1)} blok dari target`, needsChange: true, hasToolAlternative: false };
      continue;
    }

    // Tool: ranked list memberi alternatif untuk retry dengan tool berubah.
    const items = inventoryItems(bot);
    const ranked = opts.toolAlternatives
      ? opts.toolAlternatives.map((name) => items.find((item) => itemNameOf(item) === normalizeName(name))).filter(Boolean)
      : rankedToolsForBlock(block, items);
    const tool = ranked[Math.min(toolIndex, Math.max(0, ranked.length - 1))] || null;
    const requireTool = opts.allowHand === true
      ? false
      : (opts.requireTool ?? requiresToolForBlock(block));
    if (requireTool && !tool) {
      const kinds = toolKindsForBlock(block.name).join('/') || 'tool';
      return { ...base, status: 'no-tool', reason: `${base.name} butuh ${kinds}, tidak ada di inventory` };
    }
    base.tool = tool ? itemNameOf(tool) : null;
    if (tool) {
      try {
        await equipVerified(ctx, (item) => itemNameOf(item) === itemNameOf(tool), { require: true, signal: opts.signal, shouldStop: opts.shouldStop });
      } catch (error) {
        if (error.code === 'STOPPED') return { ...base, status: 'stopped', reason: error.message, error };
        return {
          ...base,
          status: error.code === 'NO_ITEM' ? 'no-tool' : 'equip-mismatch',
          reason: error.message, error,
        };
      }
    }

    const fresh = bot.blockAt(pos);
    if (!fresh || isAirName(fresh.name)) {
      return { ...base, ok: true, status: 'already-air', after: fresh ? normalizeName(fresh.name) : null };
    }
    const beforeName = normalizeName(fresh.name);
    base.name = beforeName;
    base.attempts += 1;
    try {
      if (typeof bot.lookAt === 'function') {
        await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
      }
      if (isStopped(ctx, opts)) {
        return { ...base, status: 'stopped', reason: 'dihentikan sebelum dig' };
      }
      await withTimeout(bot.dig(bot.blockAt(pos) || fresh), timeoutMs, `Dig ${beforeName}`, signal);
    } catch (error) {
      if (typeof bot.stopDigging === 'function') {
        try { bot.stopDigging(); } catch { /* abaikan */ }
      }
      const after = bot.blockAt(pos);
      const afterName = after ? normalizeName(after.name) : null;
      if (after && (isAirName(afterName) || afterName !== beforeName)) {
        return { ...base, ok: true, status: 'dug', after: afterName };
      }
      lastFailure = {
        status: error.code === 'STOPPED' ? 'stopped' : (error.code === 'TIMEOUT' ? 'timeout' : 'error'),
        reason: error.message, error, needsChange: true,
        hasToolAlternative: toolIndex + 1 < ranked.length,
      };
      if (lastFailure.status === 'stopped') break;
      continue;
    }

    await sleepChecked(ctx, opts, verifyDelayMs);
    const after = bot.blockAt(pos);
    const afterName = after ? normalizeName(after.name) : null;
    base.after = afterName;
    if (after && (isAirName(afterName) || afterName !== beforeName)) {
      return { ...base, ok: true, status: 'dug', after: afterName };
    }
    if (isStopped(ctx, opts)) {
      return { ...base, status: 'stopped', reason: 'dihentikan, blok belum hilang' };
    }
    lastFailure = {
      status: 'unverified',
      reason: `${beforeName} masih ada setelah dig dengan ${base.tool || 'tangan kosong'}`,
      needsChange: true,
      hasToolAlternative: toolIndex + 1 < ranked.length,
    };
  }

  const failure = lastFailure || { status: 'unverified', reason: 'dig tidak terverifikasi' };
  return { ...base, status: failure.status, reason: failure.reason, error: failure.error };
}

// ---- Place satu sel ----

// Referensi yang kliknya membuka UI / berinteraksi, bukan memasang blok.
// Menempelkan blok ke muka chest/door/table/furnace dan sejenisnya
// ditolak sebagai referensi.
const INTERACTIVE_REFERENCE = /(_door|_trapdoor|_fence_gate|_button|_pressure_plate|_bed|_shulker_box|_sign|_hanging_sign)$/;
const INTERACTIVE_REFERENCE_NAMES = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'crafting_table', 'furnace',
  'blast_furnace', 'smoker', 'barrel', 'anvil', 'chipped_anvil',
  'damaged_anvil', 'enchanting_table', 'brewing_stand', 'hopper',
  'dispenser', 'dropper', 'note_block', 'jukebox', 'lectern', 'grindstone',
  'smithing_table', 'cartography_table', 'fletching_table', 'loom',
  'stonecutter', 'bell', 'campfire', 'soul_campfire', 'composter',
  'cauldron', 'cake', 'respawn_anchor', 'beehive', 'bee_nest', 'lever',
  'daylight_detector', 'repeater', 'comparator', 'ladder',
]);
const NON_SOLID_REFERENCE = /(_sapling|_propagule|_flower|_tulip|_daisy|_orchid|_carpet|_candle|_rail|_mushroom)$/;

function isSolidReference(block) {
  if (!block) return false;
  const name = normalizeName(block.name);
  if (!name || isReplaceableName(name)) return false;
  if (INTERACTIVE_REFERENCE.test(name) || INTERACTIVE_REFERENCE_NAMES.has(name)) return false;
  if (NON_SOLID_REFERENCE.test(name)) return false;
  if (['torch', 'wall_torch', 'redstone_torch', 'redstone_wall_torch', 'vine',
    'glow_lichen', 'sculk_vein', 'hanging_roots', 'string', 'tripwire',
    'redstone_wire', 'snow_layer', 'lily_pad', 'seagrass', 'kelp', 'sugar_cane',
    'dead_bush', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'fire',
    'soul_fire', 'nether_portal', 'end_portal', 'water', 'lava'].includes(name)) return false;
  if (block.boundingBox) return block.boundingBox === 'block';
  return true;
}

const FACE_DIRECTIONS = [
  { x: 0, y: -1, z: 0 }, // referensi di bawah, muka atas
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 },
  { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
  { x: 0, y: 1, z: 0 }, // referensi di atas, muka bawah
];

// Kandidat referensi + muka untuk memasang di target. opts.allowedFaces /
// target.allowedFaces membatasi arah muka (mis. torch hanya muka atas
// [0,1,0]); opts.faceOrder mengurutkan ulang arah muka yang diutamakan.
function referenceCandidates(bot, targetInput, opts = {}) {
  const target = toVec3(targetInput);
  if (!bot || !target || typeof bot.blockAt !== 'function') return [];
  const allowed = opts.allowedFaces || (targetInput && targetInput.allowedFaces) || null;
  const allowedKeys = allowed
    ? new Set(allowed.map((face) => `${face.x},${face.y},${face.z}`))
    : null;
  let directions = FACE_DIRECTIONS.slice();
  const faceOrder = opts.faceOrder || (targetInput && targetInput.faceOrder);
  if (faceOrder && faceOrder.length) {
    const rank = new Map(faceOrder.map((face, index) => [`${face.x},${face.y},${face.z}`, index]));
    directions.sort((a, b) => {
      const faceA = `${-a.x},${-a.y},${-a.z}`; const faceB = `${-b.x},${-b.y},${-b.z}`;
      return (rank.get(faceA) ?? 99) - (rank.get(faceB) ?? 99);
    });
  }
  const out = [];
  for (const direction of directions) {
    const neg = (value) => (value === 0 ? 0 : -value);
    const face = new Vec3(neg(direction.x), neg(direction.y), neg(direction.z));
    if (allowedKeys && !allowedKeys.has(`${face.x},${face.y},${face.z}`)) continue;
    const referencePosition = target.offset(direction.x, direction.y, direction.z);
    const reference = bot.blockAt(referencePosition);
    if (!isSolidReference(reference)) continue;
    out.push({ reference, referencePosition, face });
  }
  return out;
}

// Titik berdiri untuk memasang di target: kaki dan kepala bot tidak boleh
// menempati sel target maupun sel di atasnya, pijakan harus solid dan
// ruang kaki/kepala kosong (bila blockAt tersedia), mata dalam jangkauan.
function placeStandCandidates(bot, targetInput, opts = {}) {
  const target = toVec3(targetInput);
  if (!target) return [];
  const reach = opts.reach ?? 5;
  const feet = botPosition(bot);
  const out = [];
  for (let dx = -3; dx <= 3; dx += 1) {
    for (let dz = -3; dz <= 3; dz += 1) {
      for (let dy = -3; dy <= 1; dy += 1) {
        if (dx === 0 && dz === 0 && dy >= -1) continue; // kolom target/atasnya
        const stand = target.offset(dx, dy, dz);
        if (stand.equals(target) || stand.equals(target.offset(0, 1, 0))
          || stand.offset(0, 1, 0).equals(target)) continue;
        const eye = Math.hypot(dx, (dy + 1.62) - 0.5, dz);
        if (eye > reach) continue;
        if (bot && typeof bot.blockAt === 'function') {
          const below = bot.blockAt(stand.offset(0, -1, 0));
          const atFeet = bot.blockAt(stand);
          const atHead = bot.blockAt(stand.offset(0, 1, 0));
          const belowSolid = below && !isReplaceableName(below.name)
            && (below.boundingBox ? below.boundingBox === 'block' : true);
          const free = (block) => !block || isReplaceableName(block.name);
          // Sel target sendiri tidak pernah jadi ruang kaki/kepala.
          if (!belowSolid || !free(atFeet) || !free(atHead)) continue;
          if (stand.equals(target) || stand.offset(0, 1, 0).equals(target)) continue;
        }
        const fromBot = feet
          ? Math.hypot(feet.x - (stand.x + 0.5), feet.y - stand.y, feet.z - (stand.z + 0.5))
          : eye;
        out.push({ stand, eyeDistance: eye, fromBot });
      }
    }
  }
  out.sort((a, b) => (a.fromBot - b.fromBot) || (a.eyeDistance - b.eyeDistance));
  return out.map((entry) => entry.stand);
}

function blockProperties(block) {
  if (!block) return null;
  if (block.properties && typeof block.properties === 'object') return block.properties;
  if (block.state && typeof block.state === 'object') return block.state;
  if (typeof block.getProperties === 'function') {
    try { return block.getProperties(); } catch { return null; }
  }
  return null;
}

function propertiesMatch(expected, actual) {
  if (!expected || !Object.keys(expected).length) return { ok: true };
  if (!actual) return { ok: false, reason: 'properties blok tidak terbaca' };
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] === undefined) return { ok: false, reason: `property ${key} tidak ada` };
    if (String(actual[key]).toLowerCase() !== String(value).toLowerCase()) {
      return { ok: false, reason: `property ${key}=${actual[key]}, diharapkan ${value}` };
    }
  }
  return { ok: true };
}

// Cek sel sudah sesuai target: nama termasuk alternatif dan properties
// lolos checker / cocok dengan properties yang diharapkan.
function cellMatchesTarget(block, target, opts = {}) {
  if (!block) return { ok: false, reason: 'sel belum termuat' };
  const names = targetNames(target, opts);
  const actualName = normalizeName(block.name);
  if (names.length && !names.includes(actualName)) {
    return { ok: false, reason: `terpasang ${actualName}, diharapkan ${names.join('/')}` };
  }
  const checker = opts.checkProperties || opts.propertiesChecker
    || (target && (target.checkProperties || target.propertiesChecker));
  if (typeof checker === 'function') {
    let verdict;
    try { verdict = checker(block, target); } catch (error) {
      return { ok: false, reason: `checker properties error: ${error.message}` };
    }
    if (verdict && typeof verdict === 'object') {
      return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason || 'properties tidak cocok' };
    }
    return verdict ? { ok: true } : { ok: false, reason: 'properties tidak cocok' };
  }
  const expected = opts.properties || (target && target.properties) || null;
  const facing = opts.facing || (target && target.facing);
  const merged = { ...(expected || {}), ...(facing ? { facing } : {}) };
  return propertiesMatch(merged, blockProperties(block));
}

function targetNames(target, opts = {}) {
  const raw = [
    ...(opts.names || []), ...(opts.alternatives || []),
    ...(target && target.names ? target.names : []),
    ...(target && target.alternatives ? target.alternatives : []),
    opts.name, target && target.name,
  ];
  return [...new Set(raw.map(normalizeName).filter(Boolean))];
}

function targetItemNames(target, opts = {}) {
  const raw = [
    opts.itemName, opts.item,
    target && target.itemName, target && target.item,
  ].filter(Boolean);
  if (raw.length) return [...new Set(raw.map(normalizeName).filter(Boolean))];
  return targetNames(target, opts);
}

const NON_BLOCKING_ENTITY = new Set([
  'item', 'xp_orb', 'experience_orb', 'arrow', 'spectral_arrow', 'trident',
  'snowball', 'egg', 'ender_pearl', 'eye_of_ender', 'fireball', 'small_fireball',
  'potion', 'splash_potion', 'lingering_potion', 'fishing_hook', 'lightning_bolt',
  'area_effect_cloud', 'falling_block', 'tnt', 'primed_tnt',
]);

function entitiesOf(ctx, opts) {
  if (opts.entities) return opts.entities;
  const bot = ctx && ctx.bot;
  if (!bot) return [];
  if (Array.isArray(bot.entities)) return bot.entities;
  if (bot.entities && typeof bot.entities === 'object') return Object.values(bot.entities);
  return [];
}

function entityBlocksCell(entity, pos) {
  if (!entity || !entity.position) return false;
  const name = normalizeName(entity.name || entity.username || '');
  if (NON_BLOCKING_ENTITY.has(name)) return false;
  const p = entity.position;
  const height = Number.isFinite(entity.height) ? entity.height : 1.8;
  const width = Number.isFinite(entity.width) ? entity.width : 0.6;
  const half = width / 2;
  const overlapsX = p.x + half > pos.x && p.x - half < pos.x + 1;
  const overlapsZ = p.z + half > pos.z && p.z - half < pos.z + 1;
  const overlapsY = p.y < pos.y + 1 && p.y + height > pos.y;
  return overlapsX && overlapsZ && overlapsY;
}

function blockingEntity(ctx, opts, pos) {
  for (const entity of entitiesOf(ctx, opts)) {
    if (entityBlocksCell(entity, pos)) return entity;
  }
  // Bot sendiri juga menghalangi sel targetnya.
  const bot = ctx && ctx.bot;
  const feet = botPosition(bot);
  if (feet && entityBlocksCell({ name: 'player', position: feet, height: 1.8, width: 0.6 }, pos)) {
    return (bot && bot.entity) || { name: 'player', position: feet };
  }
  return null;
}

// Pasang satu sel target { x, y, z, name, names/alternatives, properties,
// checkProperties, itemName } dan verifikasi hasilnya di blockAt.
//
// opts: digFirst (gali blok penghalang dulu; bawaan false, blok replaceable
// seperti rumput/air tetap bisa ditimpa), entityWaitMs/entityPollMs
// (tunggu entity keluar dari sel target), maxAttempts, stands/
// standCandidates, gotoStand, rejectedCombos (Set yang dipertahankan
// pemanggil antar panggilan), reach, timeoutMs, verifyDelayMs,
// isProtected, digOpts, sleep, signal, shouldStop.
// Kombinasi muka referensi + titik berdiri yang ditolak server dicatat di
// rejectedCombos dan tidak diulang dalam panggilan ini maupun berikutnya
// bila Set yang sama diteruskan pemanggil.
// Hasil: { ok, status, position, name, before, after, item, reference,
// face, stand, attempts, rejectedCombos, reason? }
// status: placed | already | occupied | no-reference | unreachable |
// rejected | unverified | no-item | entity-blocked | stopped.
async function placeCell(ctx, target, opts = {}) {
  const bot = ctx && ctx.bot;
  const pos = toVec3(target);
  const rejectedCombos = opts.rejectedCombos instanceof Set ? opts.rejectedCombos : new Set();
  const names = targetNames(target, opts);
  const base = {
    ok: false, position: plainPos(pos), name: names[0] || null, before: null,
    after: null, item: null, reference: null, face: null, stand: null,
    attempts: 0, rejectedCombos,
  };
  if (!bot || !pos || !names.length) {
    return { ...base, status: 'rejected', reason: 'bot, posisi, atau nama target tidak valid' };
  }
  if (typeof bot.blockAt !== 'function') {
    return { ...base, status: 'unverified', reason: 'bot.blockAt tidak tersedia' };
  }
  if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan sebelum place' };

  const existing = bot.blockAt(pos);
  if (!existing) return { ...base, status: 'unverified', reason: 'sel belum termuat (blockAt null)' };
  base.before = normalizeName(existing.name);
  base.after = base.before;
  if (cellMatchesTarget(existing, target, opts).ok) {
    return { ...base, ok: true, status: 'already' };
  }
  if (protectedCheck(ctx, opts, pos, existing)) {
    return { ...base, status: 'rejected', reason: 'sel target di zona terlindungi' };
  }

  // Sel terisi blok lain (termasuk nama benar tetapi properties salah).
  if (!isReplaceableName(existing.name)) {
    if (!opts.digFirst) {
      return { ...base, status: 'occupied', reason: `sel terisi ${base.before}` };
    }
    const dug = await digCell(ctx, pos, {
      ...(opts.digOpts || {}),
      isProtected: opts.isProtected,
      protected: opts.protected,
      sleep: opts.sleep, signal: opts.signal, shouldStop: opts.shouldStop,
    });
    if (!dug.ok) {
      return {
        ...base,
        status: dug.status === 'stopped' ? 'stopped' : 'occupied',
        reason: `gagal menggali penghalang ${base.before}: ${dug.reason || dug.status}`,
        digResult: dug,
      };
    }
    const cleared = bot.blockAt(pos);
    base.before = cleared ? normalizeName(cleared.name) : null;
    if (cleared && cellMatchesTarget(cleared, target, opts).ok) {
      return { ...base, ok: true, status: 'already', after: base.before };
    }
    if (cleared && !isReplaceableName(cleared.name)) {
      return { ...base, status: 'occupied', after: base.before, reason: `sel masih terisi ${base.before}` };
    }
  }

  const itemNames = targetItemNames(target, opts);
  const hasItem = () => inventoryItems(bot).some(
    (item) => usableItem(item) && itemNames.includes(itemNameOf(item)),
  );
  if (!hasItem()) {
    return { ...base, status: 'no-item', reason: `item ${itemNames.join('/')} tidak ada di inventory` };
  }
  if (!referenceCandidates(bot, pos, { ...opts, allowedFaces: opts.allowedFaces || (target && target.allowedFaces) }).length) {
    return { ...base, status: 'no-reference', reason: 'tidak ada muka blok solid yang bisa ditempeli' };
  }

  const gotoStand = opts.gotoStand || (ctx && ctx.gotoStand);
  const reach = opts.reach ?? 5;
  const timeoutMs = opts.timeoutMs ?? opts.placeTimeoutMs ?? 8000;
  const verifyDelayMs = opts.verifyDelayMs ?? 150;
  const signal = opts.signal || (ctx && ctx.signal);
  const maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? opts.retries ?? 8));

  // Daftar titik berdiri: dari pemanggil, hasil generate, atau posisi bot
  // saat ini bila tidak ada gotoStand.
  let stands;
  if (opts.stands || opts.standCandidates) {
    stands = (opts.stands || opts.standCandidates).map(toVec3).filter(Boolean)
      .filter((stand) => !stand.equals(pos) && !stand.equals(pos.offset(0, 1, 0))
        && !stand.offset(0, 1, 0).equals(pos));
  } else if (gotoStand) {
    stands = placeStandCandidates(bot, pos, { reach });
  } else {
    const feet = botPosition(bot);
    stands = feet ? [toVec3(feet)] : [];
  }
  if (!stands.length) {
    return { ...base, status: 'unreachable', reason: 'tidak ada titik berdiri yang aman' };
  }

  let lastFailure = null;
  let madeAttempt = false;
  let movementFailed = false;

  outer:
  for (const stand of stands) {
    // Pindah hanya bila belum berdiri di titik ini (atau belum dalam
    // jangkauan untuk stand posisi saat ini).
    const feetNow = botPosition(bot);
    const atStand = feetNow && Math.floor(feetNow.x) === stand.x
      && Math.floor(feetNow.y) === stand.y && Math.floor(feetNow.z) === stand.z;
    if (gotoStand && !atStand) {
      if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan sebelum place' };
      try {
        await gotoStand(stand, { ctx, target: pos, attempt: base.attempts + 1, purpose: 'place' });
      } catch (error) {
        movementFailed = true;
        lastFailure = { status: 'unreachable', reason: `gagal ke titik berdiri: ${error.message}`, error };
        continue;
      }
    }
    const distance = eyeDistance(bot, pos);
    if (distance !== null && distance > reach) {
      movementFailed = true;
      lastFailure = {
        status: 'unreachable',
        reason: `titik berdiri ${distance.toFixed(1)} blok dari target, jangkauan ${reach}`,
      };
      continue;
    }
    base.stand = plainPos(stand);

    // Entity di sel target: tunggu sebentar, lalu gagal apa adanya.
    const entityWaitMs = opts.entityWaitMs ?? 1500;
    const entityPollMs = Math.max(10, opts.entityPollMs ?? 200);
    let blocker = blockingEntity(ctx, opts, pos);
    let waited = 0;
    while (blocker && waited < entityWaitMs) {
      if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan saat menunggu entity' };
      await sleepChecked(ctx, opts, Math.min(entityPollMs, entityWaitMs - waited));
      waited += entityPollMs;
      blocker = blockingEntity(ctx, opts, pos);
    }
    if (blocker) {
      return {
        ...base, status: 'entity-blocked',
        reason: `entity ${normalizeName(blocker.name || blocker.username) || 'tidak dikenal'} di sel target`,
      };
    }

    const references = referenceCandidates(bot, pos, {
      ...opts, allowedFaces: opts.allowedFaces || (target && target.allowedFaces),
    });
    if (!references.length) {
      return { ...base, status: 'no-reference', reason: 'tidak ada muka blok solid yang bisa ditempeli' };
    }

    for (const candidate of references) {
      if (base.attempts >= maxAttempts) break outer;
      const comboKey = `${posKey(stand)}|${posKey(candidate.referencePosition)}|${candidate.face.x},${candidate.face.y},${candidate.face.z}`;
      if (rejectedCombos.has(comboKey)) continue;
      if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan sebelum place' };

      // Sel bisa berubah selama bergerak/menunggu; baca ulang.
      const current = bot.blockAt(pos);
      if (current && cellMatchesTarget(current, target, opts).ok) {
        return { ...base, ok: true, status: 'already', after: normalizeName(current.name) };
      }
      if (current && !isReplaceableName(current.name)) {
        return {
          ...base, status: 'occupied', after: normalizeName(current.name),
          reason: `sel terisi ${normalizeName(current.name)}`,
        };
      }
      if (!hasItem()) {
        return { ...base, status: 'no-item', reason: `item ${itemNames.join('/')} habis di inventory` };
      }

      let held;
      try {
        held = await equipVerified(ctx, itemNames, {
          require: true, signal: opts.signal, shouldStop: opts.shouldStop,
        });
      } catch (error) {
        if (error.code === 'STOPPED') return { ...base, status: 'stopped', reason: error.message, error };
        if (error.code === 'NO_ITEM') return { ...base, status: 'no-item', reason: error.message, error };
        return { ...base, status: 'rejected', reason: error.message, error };
      }
      base.item = itemNameOf(held);
      base.reference = plainPos(candidate.referencePosition);
      base.face = { x: candidate.face.x, y: candidate.face.y, z: candidate.face.z };
      base.attempts += 1;
      madeAttempt = true;

      const referenceBlock = candidate.reference
        && candidate.reference.position
        && typeof candidate.reference.position.offset === 'function'
        ? candidate.reference
        : { ...candidate.reference, position: candidate.referencePosition };
      try {
        if (typeof bot.lookAt === 'function') {
          await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
        }
        if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan sebelum place' };
        await withTimeout(
          bot.placeBlock(referenceBlock, candidate.face),
          timeoutMs, `Place ${names[0]}`, signal,
        );
      } catch (error) {
        const after = bot.blockAt(pos);
        if (after && cellMatchesTarget(after, target, opts).ok) {
          return { ...base, ok: true, status: 'placed', after: normalizeName(after.name) };
        }
        if (error.code === 'STOPPED') {
          return { ...base, status: 'stopped', reason: error.message, error };
        }
        rejectedCombos.add(comboKey);
        lastFailure = { status: 'rejected', reason: error.message, error };
        continue;
      }

      await sleepChecked(ctx, opts, verifyDelayMs);
      const after = bot.blockAt(pos);
      base.after = after ? normalizeName(after.name) : null;
      const verdict = cellMatchesTarget(after, target, opts);
      if (verdict.ok) {
        return { ...base, ok: true, status: 'placed', after: base.after };
      }
      rejectedCombos.add(comboKey);
      lastFailure = { status: 'unverified', reason: verdict.reason };
      // Blok terpasang tetapi salah nama/properties: hanya boleh dicoba
      // lagi dari kombinasi lain bila blok itu digali dulu (digFirst).
      if (after && !isReplaceableName(after.name)) {
        if (!opts.digFirst || base.attempts >= maxAttempts) {
          return { ...base, status: 'unverified', reason: verdict.reason };
        }
        const dug = await digCell(ctx, pos, {
          ...(opts.digOpts || {}),
          sleep: opts.sleep, signal: opts.signal, shouldStop: opts.shouldStop,
        });
        if (!dug.ok) return { ...base, status: 'unverified', reason: verdict.reason, digResult: dug };
      }
      if (isStopped(ctx, opts)) return { ...base, status: 'stopped', reason: 'dihentikan setelah place' };
    }
  }

  if (!madeAttempt) {
    if (movementFailed && lastFailure) {
      return { ...base, status: 'unreachable', reason: lastFailure.reason, error: lastFailure.error };
    }
    return {
      ...base, status: 'rejected',
      reason: 'semua kombinasi muka + titik berdiri sudah pernah ditolak',
    };
  }
  const failure = lastFailure || { status: 'unverified', reason: 'place tidak terverifikasi' };
  return { ...base, status: failure.status, reason: failure.reason, error: failure.error };
}

module.exports = {
  Vec3,
  CellActionError,
  NoItemError,
  EquipMismatchError,
  StoppedError,
  TOOL_TIERS,
  normalizeName,
  isAirName,
  isReplaceableName,
  toolKindsForBlock,
  requiresToolForBlock,
  rankedToolsForBlock,
  chooseToolForBlock,
  equipVerified,
  digCell,
  placeCell,
  isSolidReference,
  referenceCandidates,
  placeStandCandidates,
  cellMatchesTarget,
};

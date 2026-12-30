'use strict';

// Scaffold sementara yang aman untuk build: material bukan dirt dan bukan
// material blueprint, pathfinder tidak memasang/menggali di dalam struktur,
// setiap blok scaffold manual dicatat di ledger dan dibongkar dari atas.
//
// Modul ini murni (tanpa bot) supaya bisa diuji unit; eksekusi pasang dan
// bongkar memakai digCell/placeCell dari cell-actions.js.

// Dirt dan keluarga tanah tidak pernah jadi scaffold (aturan pengguna:
// dirt hanya untuk menambal halaman). Blok gravitasi (sand/gravel/powder)
// juga dilarang karena jatuh dan tidak bisa jadi pijakan yang dicatat.
const FORBIDDEN_SCAFFOLD_NAMES = new Set([
  'dirt', 'coarse_dirt', 'rooted_dirt', 'grass_block', 'podzol', 'mycelium',
  'dirt_path', 'farmland', 'mud', 'muddy_mangrove_roots', 'sand', 'red_sand',
  'gravel', 'suspicious_sand', 'suspicious_gravel', 'snow', 'snow_layer',
  'powder_snow', 'clay', 'soul_sand', 'soul_soil',
]);

// Blok berharga/berbahaya/sulit dibongkar tidak dipakai scaffold walau
// bentuknya blok penuh.
const NEVER_SCAFFOLD = /^(diamond|emerald|gold|iron|netherite|lapis|redstone|coal|copper|raw_iron|raw_copper|raw_gold)_block$|^(obsidian|crying_obsidian|bedrock|tnt|spawner|beacon|conduit|dragon_egg|end_portal_frame|reinforced_deepslate|hay_block|bone_block|slime_block|honey_block|magma_block|chest|trapped_chest|ender_chest|crafting_table|furnace|blast_furnace|smoker|barrel|anvil|enchanting_table|brewing_stand|hopper|dispenser|dropper|glass|tinted_glass|ice|packed_ice|blue_ice|glowstone|sea_lantern|shulker_box)$|_shulker_box$|_bed$|_door$|_trapdoor$|_leaves$|_sapling$|_slab$|_stairs$|_fence$|_fence_gate$|_carpet$|_wool$|_glass$|_glass_pane$/;

function normalizeName(name) {
  return String(name || '').trim().toLowerCase().replace(/^minecraft:/, '');
}

function nameSetOf(value) {
  const out = new Set();
  if (!value) return out;
  if (typeof value === 'string') { out.add(normalizeName(value)); return out; }
  if (value instanceof Set || Array.isArray(value)) {
    for (const entry of value) {
      const name = normalizeName(typeof entry === 'string' ? entry : entry && entry.name);
      if (name) out.add(name);
    }
    return out;
  }
  if (value instanceof Map) {
    for (const key of value.keys()) out.add(normalizeName(key));
    return out;
  }
  if (typeof value === 'object') {
    // Objek hitungan material { oak_planks: 64 } atau blueprint per nama.
    for (const key of Object.keys(value)) out.add(normalizeName(key));
  }
  return out;
}

function isForbiddenScaffoldMaterial(name, opts = {}) {
  const normalized = normalizeName(name);
  if (!normalized) return true;
  if (FORBIDDEN_SCAFFOLD_NAMES.has(normalized)) return true;
  if (/_concrete_powder$/.test(normalized)) return true;
  if (NEVER_SCAFFOLD.test(normalized)) return true;
  if (nameSetOf(opts.blueprintMaterials).has(normalized)) return true;
  const forbidden = opts.forbidden;
  if (typeof forbidden === 'function') return Boolean(forbidden(normalized));
  return nameSetOf(forbidden).has(normalized);
}

// Blok penuh yang layak jadi scaffold, urut preferensi. Planks/log hanya
// terpilih bila bukan material blueprint (disaring di atas).
const SCAFFOLD_PREFERENCES = [
  (name) => name === 'cobblestone' || name === 'cobbled_deepslate',
  (name) => ['stone', 'deepslate', 'netherrack', 'andesite', 'diorite',
    'granite', 'tuff', 'calcite', 'dripstone_block', 'basalt', 'blackstone',
    'end_stone', 'packed_mud'].includes(name),
  (name) => /_planks$/.test(name),
  (name) => /(_log|_wood|_stem|_hyphae)$/.test(name) || name === 'bamboo_block',
  (name) => /(_bricks|_brick|_concrete|_terracotta|_sandstone)$/.test(name)
    || ['bricks', 'quartz_block', 'prismarine', 'purpur_block', 'sandstone',
      'red_sandstone', 'nether_bricks', 'stone_bricks', 'mossy_cobblestone'].includes(name),
];

// Pilih item scaffold dari inventory. Dirt/coarse_dirt/sand/gravel dan
// material blueprint tidak pernah dipilih. Dalam satu tingkat preferensi,
// stack terbesar dipilih supaya material langka tidak habis duluan.
function chooseScaffoldItem(items, opts = {}) {
  const list = (items || []).filter((item) => item
    && (item.count === undefined || item.count > 0)
    && !isForbiddenScaffoldMaterial(item.name, opts));
  for (const match of SCAFFOLD_PREFERENCES) {
    const candidates = list.filter((item) => match(normalizeName(item.name)));
    if (candidates.length) {
      candidates.sort((a, b) => (b.count || 0) - (a.count || 0));
      return candidates[0];
    }
  }
  return null;
}

// ---- Movements build ----

function inExpandedBounds(pos, bounds, expand = 1) {
  if (!pos || !bounds) return false;
  return pos.x >= bounds.x0 - expand && pos.x <= bounds.x1 + expand
    && pos.y >= bounds.y0 - expand && pos.y <= bounds.y1 + expand
    && pos.z >= bounds.z0 - expand && pos.z <= bounds.z1 + expand;
}

function inProtectedZone(pos, zones) {
  if (!pos) return false;
  for (const zone of zones || []) {
    if (!zone) continue;
    if (zone.x0 !== undefined && zone.x1 !== undefined) {
      if (inExpandedBounds(pos, zone, 0)) return true;
      continue;
    }
    const radius = zone.radius ?? 8;
    const dx = pos.x - zone.x; const dy = pos.y - zone.y; const dz = pos.z - zone.z;
    if (dx * dx + dy * dy + dz * dz <= radius * radius) return true;
  }
  return false;
}

// Konfigurasi Movements pathfinder untuk build: tidak menggali, tidak
// memasang scaffold sama sekali, tidak menara 1x1, turun maksimal 1 blok.
// Exclusion break/place menutup bounds struktur +1 di semua sisi (termasuk
// satu layer di atas atap) dan zona terlindungi, sebagai pertahanan kedua
// bila canDig/scaffold diubah kode lain. Perhatikan ejaan pathfinder:
// propertinya memang "scafoldingBlocks" (satu f).
function configureBuildMovements(movements, opts = {}) {
  if (!movements || typeof movements !== 'object') {
    throw new TypeError('configureBuildMovements butuh objek Movements');
  }
  const bounds = opts.bounds || null;
  const protectedZones = opts.protectedZones || [];
  movements.canDig = false;
  movements.allow1by1towers = false;
  movements.scafoldingBlocks = [];
  movements.maxDropDown = 1;
  movements.allowParkour = false;
  movements.allowSprinting = false;

  const exclusion = (block) => {
    const pos = block && (block.position || block);
    if (!pos || !Number.isFinite(pos.x)) return 0;
    if (bounds && inExpandedBounds(pos, bounds, 1)) return 100;
    if (inProtectedZone(pos, protectedZones)) return 100;
    return 0;
  };
  exclusion.isBuildExclusion = true;
  for (const key of ['exclusionAreasBreak', 'exclusionAreasPlace']) {
    const existing = Array.isArray(movements[key])
      ? movements[key].filter((fn) => !(fn && fn.isBuildExclusion))
      : [];
    movements[key] = [...existing, exclusion];
  }
  return movements;
}

// ---- Ledger scaffold ----

function posKey(pos) {
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function blueprintKeys(blueprint) {
  const out = new Set();
  if (!blueprint) return out;
  if (blueprint instanceof Set) {
    for (const key of blueprint) out.add(String(key));
    return out;
  }
  if (blueprint instanceof Map) {
    for (const key of blueprint.keys()) out.add(String(key));
    return out;
  }
  for (const entry of blueprint || []) {
    if (entry && Number.isFinite(entry.x) && Number.isFinite(entry.y) && Number.isFinite(entry.z)) {
      out.add(posKey(entry));
    }
  }
  return out;
}

function normalizeEntry(entry, opts = {}) {
  if (!entry || !Number.isFinite(entry.x) || !Number.isFinite(entry.y) || !Number.isFinite(entry.z)) {
    return null;
  }
  const rawTime = entry.time || entry.at || entry.createdAt || entry.timestamp || null;
  const parsedTime = rawTime ? new Date(rawTime) : null;
  return {
    x: Math.floor(entry.x),
    y: Math.floor(entry.y),
    z: Math.floor(entry.z),
    name: entry.name ? normalizeName(entry.name) : null,
    owner: entry.owner || opts.owner || 'bot',
    task: entry.task || opts.task || null,
    time: parsedTime && !Number.isNaN(parsedTime.getTime()) ? parsedTime.toISOString() : null,
  };
}

// Normalisasi ledger: entri tidak valid dibuang, posisi blueprint dan zona
// terlindungi dikeluarkan, duplikat posisi digabung (data terakhir menang,
// waktu paling awal dipertahankan).
function normalizeLedger(entries, opts = {}) {
  const blueprint = blueprintKeys(opts.blueprint);
  const byKey = new Map();
  for (const raw of entries || []) {
    const entry = normalizeEntry(raw, opts);
    if (!entry) continue;
    const key = posKey(entry);
    if (blueprint.has(key)) continue;
    if (inProtectedZone(entry, opts.protectedZones)) continue;
    const previous = byKey.get(key);
    if (previous) {
      const times = [previous.time, entry.time].filter(Boolean).sort();
      byKey.set(key, { ...previous, ...entry, time: times[0] || null });
    } else {
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()];
}

// Catat satu blok scaffold. Mengembalikan ledger baru (input tidak diubah).
// Posisi blueprint/terlindungi tidak dicatat.
function recordLedger(entries, entry, opts = {}) {
  const now = opts.now || (entry && entry.time) || new Date();
  const candidate = normalizeEntry(
    { ...(entry || {}), time: (entry && entry.time) || now },
    opts,
  );
  const ledger = normalizeLedger(entries, opts);
  if (!candidate) return ledger;
  if (blueprintKeys(opts.blueprint).has(posKey(candidate))) return ledger;
  if (inProtectedZone(candidate, opts.protectedZones)) return ledger;
  return normalizeLedger([...ledger, candidate], opts);
}

// Urutan bongkar dari atas ke bawah supaya pijakan di bawahnya tidak
// dipotong lebih dulu; seri diurutkan dari yang paling lama dicatat.
function cleanupPlan(entries, opts = {}) {
  return normalizeLedger(entries, opts).sort((a, b) => (b.y - a.y)
    || String(a.time || '').localeCompare(String(b.time || ''))
    || (a.x - b.x) || (a.z - b.z));
}

// Alias dengan tanda tangan posisional lama (view-audit.js) supaya integrasi
// bertahap tidak perlu mengubah semua pemanggil sekaligus.
function normalizeScaffoldLedger(entries, blueprint = [], protectedZones = []) {
  return normalizeLedger(entries, { blueprint, protectedZones });
}
function recordScaffoldEntry(entries, pos, name, blueprint = [], protectedZones = [], meta = {}) {
  return recordLedger(entries, { ...pos, name: name || (pos && pos.name), ...meta },
    { blueprint, protectedZones, owner: meta.owner, task: meta.task, now: meta.now });
}
function scaffoldCleanupPlan(entries, blueprint = [], protectedZones = []) {
  return cleanupPlan(entries, { blueprint, protectedZones });
}

// ---- Validasi penempatan scaffold ----

function insideFootprint(pos, footprint) {
  if (!pos || !footprint) return false;
  if (footprint instanceof Set) return footprint.has(`${Math.floor(pos.x)},${Math.floor(pos.z)}`);
  if (Array.isArray(footprint)) {
    return footprint.some((entry) => entry
      && Math.floor(entry.x) === Math.floor(pos.x)
      && Math.floor(entry.z) === Math.floor(pos.z));
  }
  if (footprint.x0 !== undefined && footprint.x1 !== undefined) {
    return pos.x >= footprint.x0 && pos.x <= footprint.x1
      && pos.z >= footprint.z0 && pos.z <= footprint.z1;
  }
  return false;
}

// Validasi satu sel scaffold sebelum dipasang:
// - di luar footprint struktur (footprint eksplisit, atau bounds bila
//   footprint tidak diberikan),
// - bila footprint dan bounds sama-sama diberikan, bounds adalah area yang
//   diizinkan: sel harus di dalam bounds+1,
// - material bukan dirt/gravitasi/material blueprint/terlarang,
// - jumlah ledger belum mencapai limit (sel yang sudah tercatat tidak
//   dihitung dua kali),
// - bukan sel blueprint dan bukan zona terlindungi.
// Hasil { ok, reasons, position, material, ledgerCount, limit }.
function validateScaffoldPlacement(posInput, opts = {}) {
  const reasons = [];
  const pos = posInput && Number.isFinite(posInput.x)
    && Number.isFinite(posInput.y) && Number.isFinite(posInput.z)
    ? { x: Math.floor(posInput.x), y: Math.floor(posInput.y), z: Math.floor(posInput.z) }
    : null;
  if (!pos) {
    return { ok: false, reasons: ['invalid-position'], position: null, material: null, ledgerCount: 0, limit: opts.limit ?? null };
  }
  const material = opts.material ? normalizeName(opts.material) : null;
  if (material && isForbiddenScaffoldMaterial(material, opts)) {
    reasons.push('material-forbidden');
  }
  if (opts.footprint) {
    if (insideFootprint(pos, opts.footprint)) reasons.push('inside-footprint');
    if (opts.bounds && !inExpandedBounds(pos, opts.bounds, 1)) reasons.push('outside-bounds');
  } else if (opts.bounds) {
    if (insideFootprint(pos, opts.bounds)) reasons.push('inside-footprint');
  }
  if (blueprintKeys(opts.blueprint).has(posKey(pos))) reasons.push('blueprint-cell');
  if (inProtectedZone(pos, opts.protectedZones)) reasons.push('protected');

  const ledger = normalizeLedger(opts.ledger || [], opts);
  const alreadyRecorded = ledger.some((entry) => posKey(entry) === posKey(pos));
  const limit = opts.limit ?? null;
  if (limit !== null && !alreadyRecorded && ledger.length >= limit) {
    reasons.push('limit-reached');
  }
  return {
    ok: reasons.length === 0,
    reasons,
    position: pos,
    material,
    ledgerCount: ledger.length,
    limit,
    alreadyRecorded,
  };
}

module.exports = {
  FORBIDDEN_SCAFFOLD_NAMES,
  isForbiddenScaffoldMaterial,
  chooseScaffoldItem,
  configureBuildMovements,
  inExpandedBounds,
  inProtectedZone,
  normalizeLedger,
  recordLedger,
  cleanupPlan,
  normalizeScaffoldLedger,
  recordScaffoldEntry,
  scaffoldCleanupPlan,
  validateScaffoldPlacement,
};

'use strict';

// Skill view/audit rumah: membaca state blok apa adanya, membandingkannya
// dengan blueprint voxel terukur, lalu menandai scaffold melayang, bolong
// plafon/atap, dan blok yang tidak sinkron. Modul ini murni (tanpa bot)
// agar peta dan deteksinya bisa diuji unit; eksekusi bongkar/pasang ada
// di skills.js.

// Fondasi slab yang dibuat pengguna dan inti rumah modern di atasnya.
// Blueprint rumah wajib sejajar batas ini; blok bangunan di luar batas
// fondasi pada ketinggian rumah dianggap scaffold/bangunan meleset.
const FOUNDATION_BOUNDS = { x0: -39, x1: -15, y0: 70, y1: 70, z0: -184, z1: -164 };
const HOUSE_BOUNDS = { x0: -34, x1: -22, y0: 70, y1: 84, z0: -183, z1: -167 };
// Area pindai scaffold: cukup lebar untuk menangkap jembatan langit yang
// menjulur keluar rumah, tetapi tetap di sekitar base.
const AUDIT_SCAN_BOUNDS = { x0: -80, x1: 40, y0: 71, y1: 96, z0: -225, z1: -125 };
// Lapisan plafon/lantai/atap blueprint yang tidak boleh bolong.
const CEILING_LAYERS = [75, 80, 84];

const SCAFFOLD_PATTERN = /(_planks|_slab|_stairs|_fence|_log|_wood|_stem|_hyphae)$/;
const SCAFFOLD_NAMES = new Set([
  'cobblestone', 'cobbled_deepslate', 'stone', 'netherrack', 'dirt', 'sand', 'gravel',
]);

function keyOf(x, y, z) { return `${x},${y},${z}`; }
function posKey(pos) { return keyOf(pos.x, pos.y, pos.z); }

function inBounds(pos, bounds) {
  return Boolean(pos && bounds
    && pos.x >= bounds.x0 && pos.x <= bounds.x1
    && pos.y >= bounds.y0 && pos.y <= bounds.y1
    && pos.z >= bounds.z0 && pos.z <= bounds.z1);
}

function expandBounds(bounds, dx, dy, dz) {
  return {
    x0: bounds.x0 - dx, x1: bounds.x1 + dx,
    y0: bounds.y0 - dy, y1: bounds.y1 + dy,
    z0: bounds.z0 - dz, z1: bounds.z1 + dz,
  };
}

function blueprintMap(blueprint) {
  const map = new Map();
  for (const block of blueprint || []) map.set(posKey(block), block);
  return map;
}

function blueprintBounds(blueprint) {
  const blocks = blueprint || [];
  if (!blocks.length) return null;
  return {
    x0: Math.min(...blocks.map((b) => b.x)), x1: Math.max(...blocks.map((b) => b.x)),
    y0: Math.min(...blocks.map((b) => b.y)), y1: Math.max(...blocks.map((b) => b.y)),
    z0: Math.min(...blocks.map((b) => b.z)), z1: Math.max(...blocks.map((b) => b.z)),
  };
}

// Verifikasi sebelum memasang: koordinat dan nama blok wajib persis ada di
// blueprint. Ini yang mencegah blok dipasang meleset dari fondasi pengguna.
function verifyBlueprintPlacement(blueprint, target) {
  if (!target || !target.name) return { ok: false, reason: 'target kosong' };
  const expected = blueprintMap(blueprint).get(posKey(target));
  if (!expected) {
    return { ok: false, reason: `${target.name}@${target.x},${target.y},${target.z} di luar blueprint` };
  }
  if (expected.name !== target.name) {
    return { ok: false, reason: `blueprint ${expected.name}@${target.x},${target.y},${target.z}, bukan ${target.name}` };
  }
  return { ok: true, expected };
}

function isScaffoldLike(name) {
  return Boolean(name && (SCAFFOLD_PATTERN.test(name) || SCAFFOLD_NAMES.has(name)));
}

function symbolFor(name) {
  if (!name || name === 'air') return '.';
  if (name === 'unknown') return '?';
  if (/_log$|_wood$|_stem$|_hyphae$/.test(name)) return '#';
  if (/_planks$/.test(name)) return '=';
  if (/_slab$/.test(name)) return '-';
  if (/_stairs$/.test(name)) return '/';
  if (/glass/.test(name)) return 'G';
  if (/_door$/.test(name)) return 'D';
  if (/_fence$|_wall$/.test(name)) return 'F';
  if (name === 'torch' || name === 'lantern') return 'T';
  if (name === 'chest' || name === 'barrel' || name === 'trapped_chest') return 'C';
  if (/_bed$/.test(name) || name === 'bed') return 'B';
  if (/_sapling$/.test(name)) return '*';
  if (/_leaves$/.test(name) || name === 'leaves') return 'L';
  if (name === 'dirt' || name === 'grass_block' || name === 'coarse_dirt') return 'd';
  if (name === 'water') return '~';
  if (name === 'crafting_table') return 'K';
  if (name === 'furnace') return 'U';
  return 'x';
}

// cells: array {x,y,z,name} untuk sel yang diketahui (termasuk air bila
// pemanggil menyediakannya). Sel yang tidak ada di daftar dianggap unknown.
function cellMap(cells) {
  const map = new Map();
  for (const cell of cells || []) {
    if (!cell) continue;
    map.set(posKey(cell), cell.name || 'air');
  }
  return map;
}

function renderTopDown(cells, bounds, y, issues = new Set()) {
  const map = cellMap(cells);
  const lines = [`Y=${y} (x ${bounds.x0}..${bounds.x1}, z ${bounds.z0}..${bounds.z1})`];
  for (let z = bounds.z0; z <= bounds.z1; z += 1) {
    let row = '';
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      const key = keyOf(x, y, z);
      row += issues.has(key) ? 'X' : symbolFor(map.has(key) ? map.get(key) : 'unknown');
    }
    lines.push(`${String(z).padStart(5)} ${row}`);
  }
  return lines.join('\n');
}

// Tampilan samping: proyeksi x-y (axis 'x') atau z-y (axis 'z'); sel terisi
// bila ada blok bukan air di sepanjang garis pandang.
function renderSide(cells, bounds, axis = 'x', issues = new Set()) {
  const map = cellMap(cells);
  const horizontal = axis === 'x'
    ? Array.from({ length: bounds.x1 - bounds.x0 + 1 }, (_, i) => bounds.x0 + i)
    : Array.from({ length: bounds.z1 - bounds.z0 + 1 }, (_, i) => bounds.z0 + i);
  const lines = [`Samping ${axis}-y (y ${bounds.y1}..${bounds.y0})`];
  for (let y = bounds.y1; y >= bounds.y0; y -= 1) {
    let row = '';
    for (const h of horizontal) {
      let symbol = '.';
      let unknown = false;
      const depth = axis === 'x'
        ? Array.from({ length: bounds.z1 - bounds.z0 + 1 }, (_, i) => bounds.z0 + i)
        : Array.from({ length: bounds.x1 - bounds.x0 + 1 }, (_, i) => bounds.x0 + i);
      for (const d of depth) {
        const key = axis === 'x' ? keyOf(h, y, d) : keyOf(d, y, h);
        if (issues.has(key)) { symbol = 'X'; break; }
        if (!map.has(key)) { unknown = true; continue; }
        const name = map.get(key);
        if (name && name !== 'air') { symbol = symbolFor(name); break; }
      }
      if (symbol === '.' && unknown) symbol = '?';
      row += symbol;
    }
    lines.push(`${String(y).padStart(3)} ${row}`);
  }
  return lines.join('\n');
}

function connectedComponents(positions) {
  const remaining = new Map((positions || []).map((p) => [posKey(p), p]));
  const components = [];
  const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  while (remaining.size) {
    const [startKey, start] = remaining.entries().next().value;
    remaining.delete(startKey);
    const component = [start];
    const queue = [start];
    while (queue.length) {
      const current = queue.shift();
      for (const [dx, dy, dz] of dirs) {
        const key = keyOf(current.x + dx, current.y + dy, current.z + dz);
        if (!remaining.has(key)) continue;
        const next = remaining.get(key);
        remaining.delete(key);
        component.push(next);
        queue.push(next);
      }
    }
    components.push(component);
  }
  return components.sort((a, b) => b.length - a.length);
}

function isProtected(pos, zones) {
  return (zones || []).some((zone) => {
    const dx = pos.x - zone.x; const dy = pos.y - zone.y; const dz = pos.z - zone.z;
    const r = zone.radius ?? 8;
    return dx * dx + dy * dy + dz * dz <= r * r;
  });
}

// Audit utama. cells hanya perlu memuat blok bukan air hasil pindai plus
// sel blueprint yang diketahui (air pun dicatat agar bolong terdeteksi).
function auditVoxels(options = {}) {
  const blueprint = options.blueprint || [];
  const cells = options.cells || [];
  const foundation = options.foundation || FOUNDATION_BOUNDS;
  const house = options.house || HOUSE_BOUNDS;
  const protectedZones = options.protectedZones || [];
  const map = cellMap(cells);
  const plan = blueprintMap(blueprint);
  const bounds = blueprintBounds(blueprint) || house;

  const missing = [];
  const wrong = [];
  const unknownBlueprint = [];
  for (const expected of blueprint) {
    const key = posKey(expected);
    if (!map.has(key)) { unknownBlueprint.push(expected); continue; }
    const actual = map.get(key);
    if (!actual || actual === 'air') missing.push(expected);
    else if (actual !== expected.name) wrong.push({ ...expected, actual });
  }
  const ceilingHoles = [...missing, ...wrong].filter((b) => CEILING_LAYERS.includes(b.y));

  const nonAir = cells.filter((c) => c && c.name && c.name !== 'air');
  const extraInside = nonAir.filter((c) => (
    c.y > foundation.y1
    && inBounds(c, expandBounds(bounds, 0, 0, 0))
    && !plan.has(posKey(c))
  ));

  // Pohon alami: log dengan daun berdekatan bukan scaffold.
  const leafKeys = new Set(nonAir.filter((c) => /_leaves$/.test(c.name)).map(posKey));
  const nearLeaves = (pos) => {
    for (let dx = -2; dx <= 2; dx += 1) for (let dy = -1; dy <= 3; dy += 1) for (let dz = -2; dz <= 2; dz += 1) {
      if (leafKeys.has(keyOf(pos.x + dx, pos.y + dy, pos.z + dz))) return true;
    }
    return false;
  };

  const scaffoldCandidates = nonAir.filter((c) => {
    if (!isScaffoldLike(c.name) || plan.has(posKey(c))) return false;
    if (isProtected(c, protectedZones)) return false;
    if (c.y <= foundation.y1) return false;
    if (isLogName(c.name) && nearLeaves(c)) return false;
    const outsideFoundation = !(c.x >= foundation.x0 && c.x <= foundation.x1
      && c.z >= foundation.z0 && c.z <= foundation.z1);
    const below = map.get(keyOf(c.x, c.y - 1, c.z));
    const unsupported = below === 'air';
    // Di luar fondasi hanya blok buatan (planks/slab/stairs/fence) yang
    // dianggap scaffold; dirt/stone/log alami di bukit dan pohon bukan.
    // Di dalam fondasi, blok scaffold pada plafon lantai 1 ke atas (y>=75)
    // yang bukan blueprint juga salah tempat, walau bertumpu pada atap.
    const artificial = /(_planks|_slab|_stairs|_fence)$/.test(c.name);
    if (outsideFoundation) return artificial;
    return unsupported || c.y >= 75;
  });
  const components = connectedComponents(scaffoldCandidates).map((component) => {
    const touchesHouse = component.some((c) => inBounds(c, expandBounds(house, 3, 4, 3))
      || inBounds(c, expandBounds(foundation, 3, 14, 3)));
    return {
      size: component.length,
      touchesHouse,
      blocks: component,
      bounds: blueprintBounds(component),
      byType: countBy(component, 'name'),
    };
  });
  // Hanya komponen yang menempel/berasal dari rumah yang boleh dibongkar
  // otomatis; bangunan jauh yang tidak berhubungan hanya dilaporkan.
  const floatingScaffold = components.filter((c) => c.touchesHouse).flatMap((c) => c.blocks);
  const distantScaffold = components.filter((c) => !c.touchesHouse).flatMap((c) => c.blocks);

  const indoorPlants = nonAir.filter((c) => (
    /_sapling$/.test(c.name)
    && c.y > foundation.y1
    && c.x >= foundation.x0 && c.x <= foundation.x1
    && c.z >= foundation.z0 && c.z <= foundation.z1
    && !plan.has(posKey(c))
  ));
  const indoorPlanters = nonAir.filter((c) => (
    c.name === 'dirt' && c.y > foundation.y1
    && c.x >= foundation.x0 && c.x <= foundation.x1
    && c.z >= foundation.z0 && c.z <= foundation.z1
    && !plan.has(posKey(c))
  ));

  return {
    foundation, house, blueprintBounds: bounds,
    blueprintTotal: blueprint.length,
    present: blueprint.length - missing.length - wrong.length - unknownBlueprint.length,
    missing, wrong, unknownBlueprint, ceilingHoles,
    extraInside, components, floatingScaffold, distantScaffold,
    indoorPlants, indoorPlanters,
  };
}

function isLogName(name) {
  return /(_log|_wood|_stem|_hyphae)$/.test(String(name || ''));
}

function countBy(items, field) {
  const counts = {};
  for (const item of items || []) counts[item[field]] = (counts[item[field]] || 0) + 1;
  return counts;
}

// ---- Ledger scaffold sementara ----
// Setiap blok scaffold yang dipasang bot di luar blueprint dicatat di
// memori; setelah tahap selesai ledger wajib dibongkar sampai kosong.
function normalizeScaffoldLedger(entries, blueprint = [], protectedZones = []) {
  const plan = blueprintMap(blueprint);
  const seen = new Map();
  for (const entry of entries || []) {
    if (!entry || !Number.isFinite(entry.x) || !Number.isFinite(entry.y) || !Number.isFinite(entry.z)) continue;
    const pos = { x: Math.floor(entry.x), y: Math.floor(entry.y), z: Math.floor(entry.z), name: entry.name || null };
    if (plan.has(posKey(pos))) continue;
    if (isProtected(pos, protectedZones)) continue;
    seen.set(posKey(pos), pos);
  }
  return [...seen.values()];
}

function recordScaffoldEntry(entries, pos, name, blueprint = [], protectedZones = []) {
  const ledger = normalizeScaffoldLedger(entries, blueprint, protectedZones);
  const candidate = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z), name: name || pos.name || null };
  if (blueprintMap(blueprint).has(posKey(candidate))) return ledger;
  if (isProtected(candidate, protectedZones)) return ledger;
  if (!ledger.some((e) => posKey(e) === posKey(candidate))) ledger.push(candidate);
  return ledger;
}

// Urutan bongkar: dari yang terjauh dari rumah dan tertinggi dulu, agar
// bot mundur ke arah rumah dan tidak memotong pijakan sendiri.
function scaffoldCleanupPlan(entries, blueprint = [], protectedZones = [], house = HOUSE_BOUNDS) {
  const center = { x: (house.x0 + house.x1) / 2, z: (house.z0 + house.z1) / 2 };
  return normalizeScaffoldLedger(entries, blueprint, protectedZones)
    .sort((a, b) => {
      const da = Math.hypot(a.x - center.x, a.z - center.z);
      const db = Math.hypot(b.x - center.x, b.z - center.z);
      return db - da || b.y - a.y;
    });
}

function formatAuditSummary(report) {
  const pct = report.blueprintTotal
    ? Math.round((report.present / report.blueprintTotal) * 100) : 0;
  const lines = [
    `Audit rumah: blueprint ${report.present}/${report.blueprintTotal} terpasang (${pct}%), `
    + `hilang ${report.missing.length}, salah blok ${report.wrong.length}, `
    + `belum terpindai ${report.unknownBlueprint.length}.`,
    `Bolong plafon/atap (y${CEILING_LAYERS.join('/')}): ${report.ceilingHoles.length}`
    + (report.ceilingHoles.length
      ? ` contoh ${report.ceilingHoles.slice(0, 8).map((b) => `${b.name}@${b.x},${b.y},${b.z}`).join('; ')}` : ''),
    `Scaffold melayang menempel rumah: ${report.floatingScaffold.length} blok `
    + `${JSON.stringify(countBy(report.floatingScaffold, 'name'))} dalam `
    + `${report.components.filter((c) => c.touchesHouse).length} komponen; `
    + `komponen jauh tidak disentuh: ${report.distantScaffold.length} blok.`,
    `Blok ekstra di dalam blueprint: ${report.extraInside.length} `
    + `${JSON.stringify(countBy(report.extraInside, 'name'))}.`,
    `Sapling di dalam fondasi/rumah: ${report.indoorPlants.length}`
    + (report.indoorPlants.length
      ? ` (${report.indoorPlants.map((b) => `${b.name}@${b.x},${b.y},${b.z}`).join('; ')})` : '')
    + `; planter dirt dalam: ${report.indoorPlanters.length}.`,
  ];
  return lines.join('\n');
}

module.exports = {
  FOUNDATION_BOUNDS,
  HOUSE_BOUNDS,
  AUDIT_SCAN_BOUNDS,
  CEILING_LAYERS,
  keyOf,
  posKey,
  inBounds,
  expandBounds,
  blueprintMap,
  blueprintBounds,
  verifyBlueprintPlacement,
  isScaffoldLike,
  symbolFor,
  renderTopDown,
  renderSide,
  connectedComponents,
  auditVoxels,
  countBy,
  normalizeScaffoldLedger,
  recordScaffoldEntry,
  scaffoldCleanupPlan,
  formatAuditSummary,
};

'use strict';

// Perencana pembangunan murni: kebutuhan material dari blueprint dan stok
// chest/inventory, orientasi blok berarah, pencahayaan, dan penempatan
// taman. Tanpa bot agar dapat diuji unit; eksekusi ada di skills.js.

const RECIPES = {
  oak_planks: { from: 'oak_log', yield: 4, inputPerCraft: 1 },
  spruce_planks: { from: 'spruce_log', yield: 4, inputPerCraft: 1 },
  oak_slab: { from: 'oak_planks', yield: 6, inputPerCraft: 3 },
  spruce_slab: { from: 'spruce_planks', yield: 6, inputPerCraft: 3 },
  oak_stairs: { from: 'oak_planks', yield: 4, inputPerCraft: 6 },
  spruce_stairs: { from: 'spruce_planks', yield: 4, inputPerCraft: 6 },
  spruce_fence: { from: 'spruce_planks', yield: 3, inputPerCraft: 4 },
  oak_fence: { from: 'oak_planks', yield: 3, inputPerCraft: 4 },
  oak_door: { from: 'oak_planks', yield: 3, inputPerCraft: 6 },
  glass_pane: { from: 'glass', yield: 16, inputPerCraft: 6 },
  glass: { from: 'sand', yield: 1, inputPerCraft: 1, smelt: true },
  torch: { from: 'stick', yield: 4, inputPerCraft: 1 },
  stick: { from: 'oak_planks', yield: 4, inputPerCraft: 2 },
  chest: { from: 'oak_planks', yield: 1, inputPerCraft: 8 },
  crafting_table: { from: 'oak_planks', yield: 1, inputPerCraft: 4 },
};

function countBlocks(blocks) {
  const counts = {};
  for (const b of blocks || []) if (b && b.name && b.name !== 'air') counts[b.name] = (counts[b.name] || 0) + 1;
  return counts;
}

// Rencana material: yang kurang dari stok, diurutkan craft turunan dulu
// (slab/stairs/pane) baru bahan dasar, lengkap dengan bahan mentah setara.
function planMaterials(blocks, stock = {}) {
  const need = countBlocks(blocks);
  const rows = [];
  for (const [name, total] of Object.entries(need)) {
    const have = stock[name] || 0;
    const missing = Math.max(0, total - have);
    const recipe = RECIPES[name] || null;
    let crafts = 0; let rawNeeded = 0; let rawName = null;
    if (missing > 0 && recipe) {
      crafts = Math.ceil(missing / recipe.yield);
      rawNeeded = crafts * recipe.inputPerCraft;
      rawName = recipe.from;
    }
    rows.push({ name, need: total, have, missing, crafts, rawName, rawNeeded,
      smelt: Boolean(recipe && recipe.smelt) });
  }
  rows.sort((a, b) => b.missing - a.missing || a.name.localeCompare(b.name));
  return {
    rows,
    totalBlocks: Object.values(need).reduce((a, b) => a + b, 0),
    missingTotal: rows.reduce((a, r) => a + r.missing, 0),
    ready: rows.every((r) => r.missing === 0),
  };
}

// Orientasi yang diharapkan untuk blok berarah pada blueprint rumah:
// tangga menghadap arah naik, pintu/jendela pada dinding, torch di lantai.
function expectedOrientation(block, house) {
  if (!block) return null;
  if (/_stairs$/.test(block.name)) {
    // Tangga interior timur naik ke utara (z mengecil).
    if (house && block.x === house.x1) return { facing: 'north', half: 'bottom' };
    return { facing: 'south', half: 'bottom' };
  }
  if (/_door$/.test(block.name)) {
    if (house && block.z === house.z1) return { facing: 'south' };
    return { facing: 'north' };
  }
  if (block.name === 'torch') return { support: 'floor' };
  if (/glass_pane$/.test(block.name)) return { axis: 'wall' };
  return null;
}

// Verifikasi pasca-pasang: blok di dunia harus sama nama dan, bila state
// tersedia, orientasinya tidak terbalik.
function verifyPlacedBlock(expected, actual) {
  if (!expected) return { ok: false, reason: 'target kosong' };
  if (!actual || actual.name === 'air') return { ok: false, reason: 'blok belum terpasang' };
  if (actual.name !== expected.name) {
    return { ok: false, reason: `terpasang ${actual.name}, blueprint ${expected.name}` };
  }
  const props = actual.properties || actual.state || null;
  if (props && expected.facing && props.facing && props.facing !== expected.facing) {
    return { ok: false, reason: `orientasi ${props.facing}, diharapkan ${expected.facing}` };
  }
  return { ok: true };
}

// Pencahayaan: setiap lantai wajib punya torch/lantern tersebar, bukan
// menumpuk di satu sudut.
function lightingReport(blocks) {
  const lights = (blocks || []).filter((b) => b && (b.name === 'torch' || b.name === 'lantern'));
  const byFloor = {};
  for (const light of lights) {
    const floor = light.y <= 74 ? 'floor1' : light.y <= 79 ? 'floor2' : 'loft';
    byFloor[floor] = (byFloor[floor] || 0) + 1;
  }
  const dark = ['floor1', 'floor2', 'loft'].filter((f) => !(byFloor[f] >= 2));
  return { total: lights.length, byFloor, darkFloors: dark, ok: dark.length === 0 };
}

// Taman hanya di luar fondasi rumah; sapling di dalam fondasi salah tempat.
function gardenViolations(blocks, foundation) {
  return (blocks || []).filter((b) => b && /_sapling$/.test(b.name)
    && foundation
    && b.x >= foundation.x0 && b.x <= foundation.x1
    && b.z >= foundation.z0 && b.z <= foundation.z1);
}

// Titik berdiri aman relatif target: dalam jangkauan pasang (<=4,5) dan
// tidak tepat di posisi target.
function standCandidates(target) {
  const out = [];
  for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [3, 0], [-3, 0], [0, 3], [0, -3],
    [2, 2], [-2, -2], [2, -2], [-2, 2], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    for (const dy of [-1, -2, 0, -3, 1]) {
      const stand = { x: target.x + dx, y: target.y + dy, z: target.z + dz };
      const dist = Math.hypot(dx, dy + 1.62 - 0.5, dz);
      if (dist <= 4.5) out.push({ ...stand, dist: Number(dist.toFixed(2)) });
    }
  }
  return out.sort((a, b) => a.dist - b.dist);
}

module.exports = {
  RECIPES, countBlocks, planMaterials, expectedOrientation,
  verifyPlacedBlock, lightingReport, gardenViolations, standCandidates,
};

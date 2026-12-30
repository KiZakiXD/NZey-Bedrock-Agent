'use strict';

const { getBlueprint, missingMaterials } = require('./blueprints');

function inventoryCounts(items = []) {
  const counts = {};
  for (const item of items) {
    if (!item || !item.name) continue;
    counts[item.name] = (counts[item.name] || 0) + (item.count || 0);
  }
  return counts;
}

function usedSlots(items = []) {
  return items.filter(Boolean).length;
}

/**
 * Planner aturan sederhana. LLM/supervisor memberi goal tingkat tinggi,
 * fungsi ini mengubahnya menjadi tugas berikutnya yang aman dan terukur.
 */
function decideNextTask(state = {}, goal = {}) {
  const health = state.health ?? 20;
  const food = state.food ?? 20;
  const items = state.inventory || [];
  const counts = inventoryCounts(items);
  const depositAt = goal.inventoryDepositAt ?? 32;

  if (state.hostileNearby && health <= 10) {
    return { type: 'retreat', reason: 'Health rendah dan ada mob hostile di dekat bot' };
  }
  if (food <= 8 && items.some((item) => item && item.food)) {
    return { type: 'eat', reason: 'Food rendah' };
  }
  if (usedSlots(items) >= depositAt && state.storage) {
    return { type: 'deposit', reason: 'Inventory hampir penuh' };
  }

  if (goal.type === 'build' && goal.blueprint) {
    const blueprint = getBlueprint(goal.blueprint);
    if (!blueprint) return { type: 'error', reason: `Blueprint tidak dikenal: ${goal.blueprint}` };
    const missing = missingMaterials(blueprint, counts);
    if (Object.keys(missing).length > 0) {
      return {
        type: 'mine',
        count: goal.mineBatch || 64,
        reason: `Material ${blueprint.id} belum cukup`,
        missing,
      };
    }
    return { type: 'build', blueprint: blueprint.id, reason: `Material ${blueprint.id} cukup` };
  }

  if (goal.type === 'mine') {
    return { type: 'mine', count: goal.count || 64, reason: 'Goal mining dari owner/supervisor' };
  }
  if (goal.type === 'follow') {
    return { type: 'follow', target: goal.target, reason: 'Goal follow dari owner/supervisor' };
  }
  if (goal.type === 'deposit') {
    return { type: 'deposit', reason: 'Goal deposit dari owner/supervisor' };
  }

  return { type: 'idle', reason: 'Belum ada goal aktif' };
}


/** Keputusan supervisor otomatis; murni agar mudah diuji. */
function decideAutoTask(state = {}) {
  const health = state.health ?? 20;
  const food = state.food ?? 20;
  if (state.hostileNearby && health <= 12) return { type: 'retreat', reason: 'health menurun dan mob hostile dekat' };
  if (food <= 14 && state.hasFood) return { type: 'eat', reason: `food ${food}, makan dari inventory` };
  if (state.isNight) {
    if (state.bedKnown && !state.sleepAttemptedTonight) return { type: 'sleep', reason: 'malam hari, tidur/atur spawn di kasur' };
    return { type: state.ownerVisible ? 'follow' : 'stay', reason: 'malam hari, tetap dekat owner/home' };
  }
  if (state.storage && ((state.usedSlots ?? 0) >= Math.min(state.depositAt ?? 32, 27)
    || (state.gatherResults ?? 0) >= 128)) {
    return { type: 'deposit', reason: 'inventory >=75% atau membawa >=2 stack hasil gather' };
  }
  if ((state.rawMeat ?? 0) >= 8 && state.nearBase) {
    return { type: 'cook', reason: 'banyak daging mentah dan dekat base, memasak dulu' };
  }
  if (state.missingTools && state.missingTools.length > 0) {
    return { type: 'craft-tools', reason: `peralatan hilang/rusak: ${state.missingTools.join(', ')}` };
  }
  if (!state.hasFood && !state.huntOnCooldown) return { type: 'hunt', count: 3, reason: 'tidak ada makanan, berburu batch kecil' };
  if (state.ownerVisible && (state.ownerDistance ?? 0) > 4) return { type: 'follow', reason: 'mengikuti owner' };
  return { type: 'idle', reason: 'tidak ada kebutuhan mendesak' };
}

module.exports = { decideNextTask, decideAutoTask, inventoryCounts, usedSlots };

'use strict';

const { Vec3 } = require('vec3');
const { goals } = require('mineflayer-pathfinder');
const { getBlueprint, missingMaterials } = require('./blueprints');
const { inventoryCounts } = require('./planner');
const viewAudit = require('./view-audit');
const buildPlanner = require('./build-planner');
const blueprintCompiler = require('./blueprint-compiler');
const cellActions = require('./cell-actions');
const scaffoldMod = require('./scaffold');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Sleep yang berhenti saat tugas dibatalkan; loop panjang wajib memakai ini
// atau memeriksa ctx.shouldStop() setelah setiap await penting.
async function sleepCtx(ctx, ms) {
  const signal = ctx && ctx.signal;
  if (!signal) { await sleep(ms); return; }
  if (signal.aborted) throw signal.reason || new Error('Tugas dibatalkan.');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason || new Error('Tugas dibatalkan.')); };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
function throwIfStopped(ctx) {
  if (ctx && ctx.throwIfStopped) ctx.throwIfStopped();
  else if (ctx && ctx.shouldStop && ctx.shouldStop()) throw new Error('Tugas dibatalkan.');
}
const FOOD_NAMES = new Set([
  'apple', 'baked_potato', 'beef', 'beetroot', 'bread', 'carrot', 'chicken',
  'cooked_beef', 'cooked_chicken', 'cooked_cod', 'cooked_mutton', 'cooked_porkchop',
  'cooked_rabbit', 'cooked_salmon', 'cookie', 'dried_kelp', 'melon_slice',
  'mutton', 'porkchop', 'potato', 'pumpkin_pie', 'rabbit', 'salmon', 'sweet_berries',
  'golden_carrot', 'cooked_mutton', 'mushroom_stew', 'beetroot_soup', 'rabbit_stew',
]);
const KEEP_PATTERNS = [
  /_pickaxe$/, /_axe$/, /_shovel$/, /_hoe$/, /_sword$/, /_helmet$/, /_chestplate$/,
  /_leggings$/, /_boots$/, /^shield$/, /^water_bucket$/, /^bucket$/, /^crafting_table$/, /^furnace$/,
];
// Dirt tidak dipakai scaffold/tangga/tower; dirt hanya untuk menambal
// halaman yang ambles. Scaffold memakai cobblestone/planks/blok lain.
const SCAFFOLD_NAMES = ['cobblestone', 'cobbled_deepslate', 'stone', 'netherrack'];
const HUNTABLE_NAMES = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit', 'mooshroom', 'goat']);
const CONDITIONAL_HUNTABLE_NAMES = new Set(['hoglin']); // hostile; hanya bila health bot penuh
const OPERATION_MIN_DISTANCE_FROM_HOME = 300;
// Home base; dipakai sebagai jangkar jarak operasi jauh bila memori bot
// belum menyimpan home. Target gather/hunt tidak boleh lebih dekat dari
// OPERATION_MIN_DISTANCE_FROM_HOME blok (horizontal) dari titik ini.
const DEFAULT_HOME_POSITION = { x: 9, y: 69, z: -197 };
const MEAT_NAMES = new Set([
  'beef', 'porkchop', 'mutton', 'chicken', 'rabbit',
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_rabbit',
]);
// Tinggi dewasa per spesies; entity jauh lebih pendek dianggap anak dan dilewati.
const ADULT_HEIGHT = { cow: 1.4, mooshroom: 1.4, pig: 0.9, sheep: 1.3, chicken: 0.7, rabbit: 0.5, goat: 1.3, hoglin: 1.4 };
const WEAPON_RANK = [
  /netherite_sword$/, /diamond_sword$/, /iron_sword$/, /stone_sword$/, /golden_sword$/, /wooden_sword$/,
  /netherite_axe$/, /diamond_axe$/, /iron_axe$/, /stone_axe$/, /golden_axe$/, /wooden_axe$/,
  /trident$/, /_sword$/, /_axe$/,
];

function horizontalDistance(a,b){
  if(!a||!b) return Infinity;
  return Math.hypot(a.x-b.x,a.z-b.z);
}
function isOperationTarget(position, home, minDistance=OPERATION_MIN_DISTANCE_FROM_HOME){
  if(!home) return true;
  return horizontalDistance(position,home)>=minDistance;
}
function normalizeEntityName(entity){
  const raw=String((entity&&(entity.name||entity.displayName||entity.username))||'').toLowerCase();
  return raw.replace(/^minecraft:/,'').replace(/[\s-]+/g,'_');
}
function scanEntities(entities, botPosition, options={}){
  const limit=options.limit??30;
  return (entities||[])
    .filter((e)=>e&&e.position)
    .map((e)=>{
      const name=normalizeEntityName(e);
      return {
        id:e.id, name:name||'(tanpa nama)', rawName:e.name||null,
        displayName:e.displayName||null, kind:e.kind||null, type:e.type||null,
        username:e.username||null,
        distance:botPosition?Number(botPosition.distanceTo(e.position).toFixed(1)):null,
        position:{x:Number(e.position.x.toFixed(1)),y:Number(e.position.y.toFixed(1)),z:Number(e.position.z.toFixed(1))},
        health:(e.health===undefined?null:e.health), height:e.height??null,
        metadata:Object.fromEntries(Object.entries(e.metadata||{}).filter(([,v])=>['string','number','boolean'].includes(typeof v)).slice(0,12)),
        huntable:HUNTABLE_NAMES.has(name)||CONDITIONAL_HUNTABLE_NAMES.has(name),
      };
    })
    .sort((a,b)=>(a.distance??Infinity)-(b.distance??Infinity))
    .slice(0,limit);
}
function huntableRejection(entity, botPosition, radius = 96, excludeIds = new Set(), options = {}) {
  const entityName = normalizeEntityName(entity);
  if (!entity || !entity.position) return 'tanpa posisi';
  if (CONDITIONAL_HUNTABLE_NAMES.has(entityName)) {
    if ((options.botHealth ?? 0) < 20) return 'hoglin health bot tidak penuh';
  } else if (!HUNTABLE_NAMES.has(entityName)) return `nama ${entityName || '-'} bukan target`;
  if (excludeIds.has(entity.id)) return 'sudah gagal diburu';
  if (entity.health !== undefined && entity.health !== null && entity.health <= 0) return `health ${entity.health}`;
  const metadata = entity.metadata || {};
  const ownerValue = (v) => {
    if (typeof v === 'number') return v > 0;
    if (typeof v === 'string') return v.length > 0;
    if (v && typeof v === 'object') return ownerValue(v.value ?? v.id ?? v.eid ?? 0);
    return false;
  };
  const hasOwner = [metadata.owner_eid, metadata.owner].some(ownerValue);
  if (hasOwner || metadata.tamed === true || metadata.is_tamed === true) return 'bertuan';
  if (options.home && horizontalDistance(entity.position, options.home) < (options.minDistanceFromHome ?? OPERATION_MIN_DISTANCE_FROM_HOME)) return `jarak home ${Math.round(horizontalDistance(entity.position, options.home))} < 300`;
  const adult = ADULT_HEIGHT[entityName];
  if (adult && entity.height && entity.height < adult * 0.75) return `anak h=${entity.height}`;
  if (botPosition && botPosition.distanceTo(entity.position) > radius) return `jarak bot ${Math.round(botPosition.distanceTo(entity.position))} > ${radius}`;
  return null;
}
function isHuntable(entity, botPosition, radius = 96, excludeIds = new Set(), options = {}) {
  return huntableRejection(entity, botPosition, radius, excludeIds, options) === null;
}

function selectHuntTarget(entities, botPosition, radius = 96, excludeIds = new Set(), options = {}) {
  let best = null;
  let bestDistance = Infinity;
  for (const entity of entities || []) {
    if (!isHuntable(entity, botPosition, radius, excludeIds, options)) continue;
    const distance = botPosition ? botPosition.distanceTo(entity.position) : 0;
    if (distance < bestDistance) {
      best = entity;
      bestDistance = distance;
    }
  }
  return best;
}

function meatCount(bot) {
  return bot.inventory.items()
    .filter((item) => MEAT_NAMES.has(item.name))
    .reduce((sum, item) => sum + item.count, 0);
}

async function equipBestWeapon(ctx) {
  const items = ctx.bot.inventory.items();
  for (const pattern of WEAPON_RANK) {
    const weapon = items.find((item) => pattern.test(item.name));
    if (weapon) {
      await ctx.bot.equip(weapon, 'hand');
      return weapon.name;
    }
  }
  return null;
}


const FOOD_RANK = [
  'cooked_beef','cooked_porkchop','cooked_mutton','cooked_chicken','cooked_rabbit',
  'cooked_salmon','cooked_cod','golden_carrot','bread','baked_potato','pumpkin_pie',
  'mushroom_stew','beetroot_soup','rabbit_stew','apple','carrot','melon_slice',
  'sweet_berries','beef','porkchop','mutton','chicken','rabbit','salmon','cod',
  'potato','beetroot','cookie','dried_kelp',
];
const RISKY_FOOD = new Set(['rotten_flesh','poisonous_potato','spider_eye','pufferfish']);
function chooseFoodItem(items, foodLevel = 20) {
  const foods = (items||[]).filter((i)=>i && (FOOD_NAMES.has(i.name)||RISKY_FOOD.has(i.name)));
  for (const name of FOOD_RANK) { const f=foods.find((i)=>i.name===name); if(f) return f; }
  const safe=foods.find((i)=>!RISKY_FOOD.has(i.name)); if(safe) return safe;
  return foodLevel<=4 ? (foods[0]||null) : null;
}
function isBedBlock(block){ return Boolean(block && (block.name==='bed'||/_bed$/.test(block.name))); }
function selectBedBlock(blocks, botPosition){
  let best=null,bestD=Infinity;
  for(const b of blocks||[]){ if(!isBedBlock(b)||!b.position) continue;
    const d=botPosition?botPosition.distanceTo(b.position):0;
    if(d<bestD){best=b;bestD=d;} }
  return best;
}
const STONE_NAMES=new Set(['stone','cobblestone','deepslate','cobbled_deepslate','andesite','diorite','granite','tuff','calcite']);
function isLogBlock(block){ return Boolean(block && /(_log|_wood|_stem|_hyphae)$/.test(block.name)); }
function isStoneBlock(block){ return Boolean(block && STONE_NAMES.has(block.name)); }

const WOOD_TYPES = ['oak','spruce','birch','jungle','acacia','dark_oak','mangrove','cherry','pale_oak','crimson','warped','bamboo'];
const WOOD_ALIASES = { darkoak:'dark_oak', paleoak:'pale_oak', kayu:'oak' };
function normalizeWoodType(value){
  if(!value) return null;
  const v=String(value).toLowerCase().replace(/[\s-]+/g,'_');
  if(WOOD_TYPES.includes(v)) return v;
  return WOOD_ALIASES[v.replace(/_/g,'')] || null;
}
function woodTypeOfLog(name){
  const m=String(name||'').match(/^([a-z_]+?)_(log|wood|stem|hyphae)$/);
  if(!m) return null;
  const base=m[1].replace(/^stripped_/,'');
  return WOOD_TYPES.includes(base)?base:null;
}
function parseGatherArgs(args=[]){
  const type=String(args[0]||'').toLowerCase();
  if(!['wood','stone','food','dirt'].includes(type)) return null;
  let woodType=null; let count=null;
  for(const arg of args.slice(1)){
    const wt=normalizeWoodType(arg);
    if(wt && type==='wood'){ woodType=wt; continue; }
    const n=Number(arg);
    if(Number.isFinite(n)&&n>0) count=Math.floor(n);
  }
  // Dirt bawaan satu stack: stok isian flatten memang dibawa per stack.
  if(count===null) count=type==='food'?3:type==='dirt'?64:16;
  count=Math.max(1,Math.min(type==='food'?100:1024,count));
  return { type, woodType, count };
}
const DEFAULT_PROTECTED_ZONES=[{x:-7,y:69,z:-201,radius:8,label:'pohon sarang lebah'}];
function isProtectedPosition(position,zones){
  if(!position) return false;
  for(const zone of zones||[]){
    const dx=position.x-zone.x, dy=position.y-zone.y, dz=position.z-zone.z;
    const r=zone.radius??8;
    if(dx*dx+dy*dy+dz*dz<=r*r) return true;
  }
  return false;
}
function ensureDefaultProtectedZones(store){
  if(!Array.isArray(store.memory.protectedZones)){
    store.setMemory('protectedZones', DEFAULT_PROTECTED_ZONES.map((z)=>({...z})));
  }
  return store.memory.protectedZones;
}
// Ledger scaffold sementara: blok di luar blueprint rumah yang dipasang bot
// untuk naik/berdiri dicatat di memori dan wajib dibongkar setelah tahap
// selesai. Tanpa ledger, scaffold pathfinder berubah jadi jembatan langit.
function scaffoldLedger(store){
  return scaffoldMod.normalizeLedger(
    store.memory.scaffoldLedger || [], modernHousePlan(), ensureDefaultProtectedZones(store));
}
function recordScaffold(ctx, pos, name){
  if(!ctx || !ctx.store || !pos) return [];
  const ledger=scaffoldMod.recordLedger(
    ctx.store.memory.scaffoldLedger || [], pos, name,
    { blueprint: modernHousePlan(), protectedZones: ensureDefaultProtectedZones(ctx.store),
      owner: ctx.taskName || 'manual', task: ctx.taskName || null, taskId: ctx.taskId || null });
  ctx.store.setMemory('scaffoldLedger', ledger);
  return ledger;
}
const TEMP_STATION_NAMES = new Set(['crafting_table','furnace','smoker','chest','barrel']);
function recordScaffoldFromBlockUpdate(store, oldBlock, newBlock, taskName){
  if(!store || !newBlock || !newBlock.position || !taskName) return false;
  if(oldBlock && oldBlock.name && oldBlock.name!=='air') return false;
  // Semua tugas dicatat, bukan hanya build: rescue/climb/teardown/auto juga
  // pernah meninggalkan scaffold. Blok blueprint dan zona terlindungi
  // dikeluarkan oleh ledger sendiri.
  if(!viewAudit.isScaffoldLike(newBlock.name) && !TEMP_STATION_NAMES.has(newBlock.name)) return false;
  const before=(store.memory.scaffoldLedger||[]).length;
  const ledger=scaffoldMod.recordLedger(
    store.memory.scaffoldLedger || [], newBlock.position, newBlock.name,
    { blueprint: modernHousePlan(), protectedZones: ensureDefaultProtectedZones(store),
      owner: taskName, task: taskName });
  store.setMemory('scaffoldLedger', ledger);
  return ledger.length>before;
}
const GATHER_RESULT_PATTERN=/(_log|_wood|_stem|_hyphae|_planks)$/;
function gatherResultCount(items){
  return (items||[]).filter((i)=>i&&(GATHER_RESULT_PATTERN.test(i.name)||MEAT_NAMES.has(i.name)||['cobblestone','cobbled_deepslate'].includes(i.name)))
    .reduce((sum,i)=>sum+(i.count||0),0);
}
function shouldDeposit(items,options={}){
  const totalSlots=options.totalSlots??36;
  const used=(items||[]).filter(Boolean).length;
  if(used>=Math.ceil(totalSlots*0.75)) return {deposit:true,reason:`inventory terisi ${used}/${totalSlots} slot (>=75%)`};
  const results=gatherResultCount(items);
  if(results>=(options.gatherStackLimit??128)) return {deposit:true,reason:`membawa ${results} hasil gather (>=2 stack)`};
  return {deposit:false,reason:'inventory belum perlu dideposit'};
}
const RAW_MEAT={beef:'cooked_beef',porkchop:'cooked_porkchop',mutton:'cooked_mutton',chicken:'cooked_chicken',rabbit:'cooked_rabbit',cod:'cooked_cod',salmon:'cooked_salmon',potato:'baked_potato'};
function rawMeatCount(items){ return (items||[]).filter((i)=>i&&RAW_MEAT[i.name]).reduce((sum,i)=>sum+(i.count||0),0); }
const ARMOR_SLOTS={head:[/_helmet$/],torso:[/_chestplate$/],legs:[/_leggings$/],feet:[/_boots$/]};
const ARMOR_SLOT_INDEX={head:5,torso:6,legs:7,feet:8};
function armorToEquip(items,equippedNames={}){
  const plan=[];
  for(const [slot,patterns] of Object.entries(ARMOR_SLOTS)){
    if(equippedNames[slot]) continue;
    const item=(items||[]).find((i)=>i&&patterns.some((re)=>re.test(i.name)));
    if(item) plan.push({slot,name:item.name});
  }
  return plan;
}

function selectGatherBlock(blocks, botPosition, type, excludeKeys=new Set(), options={}){
  const match=type==='wood'?isLogBlock:isStoneBlock;
  const botY=botPosition?Math.floor(botPosition.y):null;
  // Kolom pohon diambil dari log terendah berurutan ke atas. Log agak di atas
  // (sampai bot.y+4) tetap diambil selama kolomnya mulai dari dekat tanah,
  // sehingga setelah log bawah ditebang log berikutnya masih dalam jangkauan
  // mining dari tanah. Kolom yang log terendahnya melayang di tajuk dilewati
  // agar pathfinder tidak mengejar target mustahil.
  const columns=new Map();
  for(const b of blocks||[]){ if(!match(b)||!b.position) continue;
    if(options.woodType&&woodTypeOfLog(b.name)!==options.woodType) continue;
    if(isProtectedPosition(b.position,options.protectedZones)) continue;
    if(options.home&&!isOperationTarget(b.position,options.home,options.minDistanceFromHome)) continue;
    const k=`${b.position.x},${b.position.y},${b.position.z}`;
    const col=`${b.position.x},${b.position.z}`;
    if(excludeKeys.has(k)||excludeKeys.has(col)) continue;
    if(botY!==null&&(b.position.y<botY-2||b.position.y>botY+4)) continue;
    const prev=columns.get(col);
    if(!prev||b.position.y<prev.position.y) columns.set(col,b);
  }
  if(botY!==null){
    for(const [col,b] of columns){ if(b.position.y>botY+2) columns.delete(col); }
  }
  let best=null,bestD=Infinity;
  for(const b of columns.values()){
    const d=botPosition?botPosition.distanceTo(b.position):0;
    if(d<bestD){best=b;bestD=d;} }
  return best;
}
// ---- Gather dirt jauh ----
// Dirt isian flatten tidak boleh berasal dari galian sekitar base, jadi
// gather dirt hanya menggali dirt/grass_block permukaan pada jarak minimal
// 300 blok dari home (9 69 -197). Blok dekat base tidak pernah dipilih,
// walaupun bot sedang berdiri di halaman base.
const DIRT_GATHER_NAMES = new Set(['dirt', 'grass_block']);
function isDirtGatherBlock(block) {
  return Boolean(block && DIRT_GATHER_NAMES.has(block.name));
}
function selectDirtGatherBlock(blocks, botPosition, excludeKeys = new Set(), options = {}) {
  const home = options.home || DEFAULT_HOME_POSITION;
  const minDistance = options.minDistanceFromHome ?? OPERATION_MIN_DISTANCE_FROM_HOME;
  const botY = botPosition ? Math.floor(botPosition.y) : null;
  const botColumn = botPosition
    ? `${Math.floor(botPosition.x)},${Math.floor(botPosition.z)}` : null;
  // Satu blok teratas per kolom: yang digali adalah permukaan, bukan
  // menggali turun membuat lubang dalam di satu titik.
  const columns = new Map();
  for (const b of blocks || []) {
    if (!isDirtGatherBlock(b) || !b.position) continue;
    if (!isOperationTarget(b.position, home, minDistance)) continue;
    if (isProtectedPosition(b.position, options.protectedZones || [])) continue;
    const key = `${b.position.x},${b.position.y},${b.position.z}`;
    const column = `${b.position.x},${b.position.z}`;
    if (column === botColumn) continue; // jangan gali tanah di bawah kaki sendiri
    if (excludeKeys.has(key) || excludeKeys.has(column)) continue;
    if (botY !== null && (b.position.y < botY - 2 || b.position.y > botY + 2)) continue;
    const prev = columns.get(column);
    if (!prev || b.position.y > prev.position.y) columns.set(column, b);
  }
  let best = null; let bestD = Infinity;
  for (const b of columns.values()) {
    const d = botPosition ? botPosition.distanceTo(b.position) : 0;
    if (d < bestD) { best = b; bestD = d; }
  }
  return best;
}
// Titik langkah menjauhi home saat bot masih di dalam radius 300 blok atau
// belum menemukan dirt: bergerak per langkah pendek dan memindai ulang,
// bukan satu goto ratusan blok yang mudah gagal di tengah jalan. Arah
// awal menjauhi home; dari home persis arahnya ke selatan (z+), searah
// waypoint perluasan hunt. directionOffset memutar arah 45 derajat per
// satuan bila langkah sebelumnya gagal.
function dirtGatherTravelWaypoint(botPosition, home = DEFAULT_HOME_POSITION, options = {}) {
  const step = options.step ?? 32;
  const dx = botPosition.x - home.x;
  const dz = botPosition.z - home.z;
  let angle = (dx === 0 && dz === 0) ? Math.PI / 2 : Math.atan2(dz, dx);
  angle += (options.directionOffset || 0) * (Math.PI / 4);
  // Bulatkan ke 8 arah mata angin agar langkahnya lurus dan terprediksi.
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  return {
    x: Math.floor(botPosition.x + Math.cos(snapped) * step),
    y: Math.floor(botPosition.y),
    z: Math.floor(botPosition.z + Math.sin(snapped) * step),
  };
}
function isChestBlock(block){ return Boolean(block && ['chest','trapped_chest','barrel'].includes(block.name)); }
function selectChestBlock(blocks, botPosition){
  let best=null,bestD=Infinity;
  for(const b of blocks||[]){ if(!isChestBlock(b)||!b.position) continue;
    const d=botPosition?botPosition.distanceTo(b.position):0;
    if(d<bestD){best=b;bestD=d;} }
  return best;
}
async function findAndSetStorage(ctx, radius=32){
  const positions=ctx.bot.findBlocks({matching:(b)=>isChestBlock(b),maxDistance:radius,count:32});
  const chest=selectChestBlock(positions.map((pos)=>ctx.bot.blockAt(pos)),ctx.bot.entity.position);
  if(!chest) return null;
  const pos={x:chest.position.x,y:chest.position.y,z:chest.position.z};
  ctx.store.setMemory('storage',pos);
  ctx.store.event('task',`Storage diatur ke ${chest.name} di ${pos.x} ${pos.y} ${pos.z}`);
  return {...pos,name:chest.name};
}
function withTimeout(promise, ms, label){
  return Promise.race([promise, sleep(ms).then(()=>{throw new Error(`${label} timeout`);})]);
}

function toVec3(position) {
  if (!position) return null;
  return new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z));
}

function inventoryItems(bot) {
  return bot.inventory.items().map((item) => ({
    name: item.name,
    count: item.count,
    slot: item.slot,
    food: FOOD_NAMES.has(item.name),
  }));
}

function isSolid(block) {
  return Boolean(block && block.boundingBox === 'block' && block.name !== 'air');
}

function isSafeStand(bot, position) {
  const feet = bot.blockAt(position);
  const head = bot.blockAt(position.offset(0, 1, 0));
  const below = bot.blockAt(position.offset(0, -1, 0));
  return isSolid(below) && (!feet || feet.name === 'air') && (!head || head.name === 'air');
}

async function gotoPosition(ctx, position, range = 1) {
  throwIfStopped(ctx);
  const target = toVec3(position);
  if (!target) throw new Error('Posisi tujuan belum diatur.');
  const goal = new goals.GoalNear(target.x, target.y, target.z, range);
  const moving = ctx.bot.pathfinder.goto(goal);
  const signal = ctx && ctx.signal;
  if (!signal) { await moving; return; }
  let onAbort;
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => {
      if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
      reject(signal.reason || new Error('Tugas dibatalkan.'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([moving, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  throwIfStopped(ctx);
}

const SOFT_BLOCK_NAMES = new Set([
  'vine', 'tall_grass', 'short_grass', 'grass', 'fern', 'large_fern', 'dead_bush',
  'snow', 'snow_layer', 'cobweb', 'web', 'shelf_mushroom', 'brown_mushroom', 'red_mushroom',
]);
function isLeavesBlock(block) {
  return Boolean(block && (/_leaves$/.test(block.name) || block.name === 'leaves' || /leaves$/.test(block.name)));
}
function isUnstuckDiggable(block, protectedZones = [], options = {}) {
  if (!block || !block.position || block.name === 'air') return false;
  if (isProtectedPosition(block.position, protectedZones)) return false;
  if (isChestBlock(block) || isBedBlock(block)) return false;
  if (isLeavesBlock(block) || SOFT_BLOCK_NAMES.has(block.name)) return true;
  // Log yang persis menghalangi kepala/kaki hanya sebagai jalan terakhir,
  // setelah daun dan tanaman lunak tidak ada. Blok bangunan lain tidak digali.
  return Boolean(options.allowLog && isLogBlock(block));
}
function unstuckDigPriority(block) {
  if (isLeavesBlock(block)) return 0;
  if (SOFT_BLOCK_NAMES.has(block.name)) return 1;
  return 2;
}
function selectUnstuckDigTargets(blocks, botPosition, protectedZones = [], options = {}) {
  const feetY = botPosition ? Math.floor(botPosition.y) : null;
  return (blocks || [])
    .filter((block) => isUnstuckDiggable(block, protectedZones, options))
    .sort((a, b) => {
      const pa = unstuckDigPriority(a); const pb = unstuckDigPriority(b);
      if (pa !== pb) return pa - pb;
      // Blok setinggi kepala didahulukan, lalu yang terdekat.
      const ha = feetY !== null && a.position.y === feetY + 1 ? 0 : 1;
      const hb = feetY !== null && b.position.y === feetY + 1 ? 0 : 1;
      if (ha !== hb) return ha - hb;
      const da = botPosition ? botPosition.distanceTo(a.position) : 0;
      const db = botPosition ? botPosition.distanceTo(b.position) : 0;
      return da - db;
    });
}
function chooseScaffoldItem(items, options = {}) {
  // Dirt/sand/gravel dan material blueprint tidak pernah jadi scaffold.
  return scaffoldMod.chooseScaffoldItem(items, {
    blueprintMaterials: options.blueprintMaterials || houseMaterialCounts(modernHousePlan()),
    forbidden: options.forbidden,
  });
}
function isMovementTask(name) {
  return /^(goto|come|follow|deposit|gather|hunt|plant|clear|flatten|auto follow|auto return|auto retreat|auto deposit)\b/.test(String(name || ''));
}
function isStuckMovement(sample = {}) {
  const thresholdMs = sample.thresholdMs ?? 30000;
  if (!isMovementTask(sample.taskName)) return false;
  if (!sample.startPosition || !sample.position) return false;
  if ((sample.now ?? Date.now()) - (sample.startedAt ?? 0) < thresholdMs) return false;
  const dx = sample.position.x - sample.startPosition.x;
  const dy = sample.position.y - sample.startPosition.y;
  const dz = sample.position.z - sample.startPosition.z;
  return Math.hypot(dx, dy, dz) < (sample.minDistance ?? 0.5);
}
function nearbyBlockSummary(bot, radius = 1) {
  const origin = toVec3(bot.entity.position);
  const names = [];
  for (let dy = -1; dy <= 2; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        const pos = origin.offset(dx, dy, dz);
        const block = bot.blockAt(pos);
        if (block && block.name !== 'air') names.push(`${block.name}@${pos.x},${pos.y},${pos.z}`);
      }
    }
  }
  return names;
}
async function tryEscapeCandidates(ctx, startPosition) {
  const origin = toVec3(ctx.bot.entity.position);
  const candidates = [];
  for (let radius = 2; radius <= 5; radius += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
        for (const dy of [0, 1, -1, 2]) {
          const pos = origin.offset(dx, dy, dz);
          if (isSafeStand(ctx.bot, pos)) candidates.push(pos);
        }
      }
    }
    if (candidates.length >= 8) break;
  }
  candidates.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin));
  for (const candidate of candidates.slice(0, 8)) {
    if (ctx.shouldStop()) break;
    try {
      await withTimeout(gotoPosition(ctx, candidate, 1), 9000, 'Unstuck goto titik aman');
      if (ctx.bot.entity.position.distanceTo(startPosition) > 1.5) return candidate;
    } catch { /* coba kandidat berikutnya */ }
    try { ctx.bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
  }
  return null;
}
async function unstuck(ctx) {
  const bot = ctx.bot;
  const zones = ensureDefaultProtectedZones(ctx.store);
  const startPosition = bot.entity.position.clone ? bot.entity.position.clone() : { ...bot.entity.position };
  let dug = 0;
  const dugNames = [];
  try { bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
  try { bot.clearControlStates(); } catch { /* abaikan */ }
  const moved = () => bot.entity.position.distanceTo(startPosition);
  // Turun dari tajuk pohon: gali daun/log tepat di bawah kaki sampai tanah.
  for (let step = 0; step < 12 && !ctx.shouldStop(); step += 1) {
    const belowPos = toVec3(bot.entity.position).offset(0, -1, 0);
    const below = bot.blockAt(belowPos);
    if (!below || below.name === 'air') break;
    if (!(isLeavesBlock(below) || isLogBlock(below))) break;
    if (isProtectedPosition(belowPos, zones)) break;
    try {
      await equipBestTool(ctx, below).catch(() => {});
      await bot.lookAt(belowPos.offset(0.5, 0.5, 0.5), true);
      await withTimeout(bot.dig(bot.blockAt(belowPos)), 15000, 'Unstuck turun dari pohon');
      dug += 1; dugNames.push(below.name);
      await sleep(600);
    } catch { break; }
  }
  const directions = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];
  for (let round = 0; round < 6 && !ctx.shouldStop(); round += 1) {
    // 1) Gali daun/tanaman lunak di sekitar kaki dan kepala; log penghalang
    // hanya pada putaran akhir bila tidak ada pilihan lain.
    const origin = toVec3(bot.entity.position);
    const around = [];
    for (let dy = 0; dy <= 2; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        for (let dz = -1; dz <= 1; dz += 1) {
          if (dx === 0 && dz === 0 && dy < 2) continue;
          const block = bot.blockAt(origin.offset(dx, dy, dz));
          if (block) around.push(block);
        }
      }
    }
    const targets = selectUnstuckDigTargets(around, bot.entity.position, zones, { allowLog: round >= 3 });
    for (const target of targets.slice(0, 6)) {
      if (ctx.shouldStop()) break;
      const fresh = bot.blockAt(target.position);
      if (!isUnstuckDiggable(fresh, zones, { allowLog: round >= 3 })) continue;
      try {
        await equipBestTool(ctx, fresh).catch(() => {});
        await bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true);
        await withTimeout(bot.dig(fresh), 15000, 'Unstuck menggali penghalang');
        dug += 1;
        dugNames.push(fresh.name);
      } catch (error) {
        ctx.store.event('warning', `Unstuck gagal menggali ${fresh.name} di ${fresh.position}: ${error.message}`);
      }
    }
    // 2) Coba pathfinder ke titik aman terdekat (daun boleh digali pathfinder).
    const escaped = await tryEscapeCandidates(ctx, startPosition);
    if (escaped || moved() > 1.5) {
      const pos = bot.entity.position;
      ctx.store.event('task', `Unstuck berhasil: bergerak ${moved().toFixed(1)} blok, menggali ${dug} blok`);
      return { freed: true, dug, dugNames, moved: moved(), position: { x: pos.x, y: pos.y, z: pos.z }, reason: 'berhasil keluar ke titik aman' };
    }
    // 3) Lompat dan bergerak terkontrol ke arah bergiliran.
    const [dx, dz] = directions[round % directions.length];
    try {
      await bot.lookAt(bot.entity.position.offset(dx * 3, 0.5, dz * 3), true);
      bot.setControlState('jump', true);
      bot.setControlState('forward', true);
      await sleep(800);
    } catch { /* abaikan */ } finally {
      try { bot.clearControlStates(); } catch { /* abaikan */ }
    }
    if (moved() > 1.5) break;
    // 4) Bila di lubang/tajuk tanpa jalan keluar, menara scaffold 1x1.
    const scaffold = chooseScaffoldItem(bot.inventory.items());
    const below = bot.blockAt(toVec3(bot.entity.position).offset(0, -1, 0));
    if (scaffold && below && round >= 1) {
      try {
        await bot.equip(scaffold, 'hand');
        await bot.lookAt(bot.entity.position.offset(0, -1, 0), true);
        bot.setControlState('jump', true);
        await sleep(300);
        await withTimeout(bot.placeBlock(below, new Vec3(0, 1, 0)), 5000, 'Unstuck menara scaffold');
        recordScaffold(ctx, below.offset(0, 1, 0), scaffold.name);
        await sleep(350);
      } catch (error) {
        ctx.store.event('warning', `Unstuck scaffold gagal: ${error.message}`);
      } finally {
        try { bot.clearControlStates(); } catch { /* abaikan */ }
      }
      const escapedAfterTower = await tryEscapeCandidates(ctx, startPosition);
      if (escapedAfterTower || moved() > 1.5) break;
    }
  }
  const pos = bot.entity.position;
  const freed = moved() > 1.5;
  const nearby = nearbyBlockSummary(bot, 1);
  ctx.store.event('task', `Unstuck ${freed ? 'berhasil' : 'belum berhasil'}: bergerak ${moved().toFixed(1)} blok, menggali ${dug} blok, posisi ${pos}`);
  return {
    freed, dug, dugNames, moved: moved(),
    position: { x: pos.x, y: pos.y, z: pos.z },
    nearby,
    reason: freed ? 'berhasil bergerak keluar' : 'belum menemukan jalan keluar',
  };
}

// ---- Tanam sapling (farm kayu) ----
const SAPLING_SOIL_NAMES = new Set(['dirt','grass_block','podzol','coarse_dirt','rooted_dirt','moss_block']);
function parsePlantArgs(args=[]){
  let woodType='oak'; let count=null;
  for(const arg of args){
    const wt=normalizeWoodType(arg);
    if(wt){ woodType=wt; continue; }
    const n=Number(arg);
    if(Number.isFinite(n)&&n>0) count=Math.floor(n);
  }
  if(count===null) count=8;
  return { woodType, count:Math.max(1,Math.min(64,count)) };
}
function plantGridOffsets(maxRadius=32, spacing=4){
  const offsets=[];
  for(let dx=-maxRadius;dx<=maxRadius;dx+=spacing){
    for(let dz=-maxRadius;dz<=maxRadius;dz+=spacing){
      if(dx===0&&dz===0) continue;
      offsets.push({x:dx,z:dz,d:Math.hypot(dx,dz)});
    }
  }
  // Utamakan sisi timur/tenggara base (jauh dari zona lebah di barat), lalu terdekat.
  return offsets.sort((a,b)=>{
    const score=(o)=>o.d-(o.x>0?6:0)-(o.z>0?2:0);
    return score(a)-score(b);
  }).map(({x,z})=>({x,z}));
}
function isPlantSpot(blockAt, soilPos, options={}){
  if(!soilPos) return false;
  if(isProtectedPosition(soilPos, options.protectedZones||[])) return false;
  for(const avoid of options.avoid||[]){
    if(!avoid) continue;
    const dx=soilPos.x-avoid.x, dz=soilPos.z-avoid.z;
    const r=avoid.radius??5;
    if(dx*dx+dz*dz<=r*r) return false;
  }
  for(const other of options.existing||[]){
    if(!other) continue;
    const dx=soilPos.x-other.x, dz=soilPos.z-other.z;
    if(dx*dx+dz*dz<9) return false; // minimal 3 blok dari sapling lain
  }
  const soil=blockAt(soilPos);
  if(!soil||!SAPLING_SOIL_NAMES.has(soil.name)) return false;
  for(let dy=1;dy<=5;dy++){
    const above=blockAt({x:soilPos.x,y:soilPos.y+dy,z:soilPos.z});
    if(!above) continue;
    if(above.name==='air') continue;
    if(dy===1&&SOFT_BLOCK_NAMES.has(above.name)) continue;
    return false;
  }
  // Sekitar tanah tidak boleh ada chest/kasur/portal/log/sapling (area bangunan).
  for(let dx=-1;dx<=1;dx++) for(let dz=-1;dz<=1;dz++) for(let dy=0;dy<=2;dy++){
    const b=blockAt({x:soilPos.x+dx,y:soilPos.y+dy,z:soilPos.z+dz});
    if(!b) continue;
    if(isChestBlock(b)||isBedBlock(b)||/portal/.test(b.name)||isLogBlock(b)||/_sapling$/.test(b.name)) return false;
  }
  return true;
}
function selectPlantSpots(blockAt, anchor, count, options={}){
  const spots=[];
  const existing=[...(options.existing||[])];
  for(const off of plantGridOffsets(options.maxRadius??32, options.spacing??4)){
    if(spots.length>=count) break;
    for(const dy of [0,-1,1,-2,2]){
      const soilPos={x:anchor.x+off.x,y:anchor.y+dy,z:anchor.z+off.z};
      if(isPlantSpot(blockAt,soilPos,{...options,existing})){
        spots.push(soilPos); existing.push({x:soilPos.x,y:soilPos.y+1,z:soilPos.z});
        break;
      }
    }
  }
  return spots;
}
async function plantSaplings(ctx, woodType='oak', count=8){
  const saplingName=`${woodType}_sapling`;
  const have=()=>ctx.bot.inventory.items().filter((i)=>i.name===saplingName).reduce((a,i)=>a+i.count,0);
  if(have()<count){
    await withdrawFromStorage(ctx,[saplingName],count-have()).catch(()=>0);
  }
  const available=have();
  if(available===0) return {planted:[],reason:`tidak ada ${saplingName} di inventory maupun storage`};
  const target=Math.min(count,available);
  const anchor=toVec3(ctx.store.memory.home||ctx.store.memory.storage||ctx.bot.entity.position);
  // Portal user (bila ada di dekat base) dihindari radius 6.
  const avoid=[
    ctx.store.memory.storage?{...ctx.store.memory.storage,radius:5}:null,
    ctx.store.memory.home?{...ctx.store.memory.home,radius:4}:null,
    ctx.store.memory.spawnBed?{...ctx.store.memory.spawnBed,radius:5}:null,
  ];
  try{
    const portals=ctx.bot.findBlocks({matching:(b)=>b&&/portal/.test(b.name),maxDistance:48,count:16})||[];
    for(const pos of portals) avoid.push({x:pos.x,y:pos.y,z:pos.z,radius:6});
  }catch{ /* findBlocks portal opsional */ }
  const existing=Array.isArray(ctx.store.memory.plantedSaplings)?ctx.store.memory.plantedSaplings:[];
  const blockAt=(pos)=>ctx.bot.blockAt(new Vec3(pos.x,pos.y,pos.z));
  const spots=selectPlantSpots(blockAt,anchor,target,{
    protectedZones:ensureDefaultProtectedZones(ctx.store), avoid, existing,
  });
  if(spots.length===0) return {planted:[],reason:'tidak ada tanah datar aman dekat base untuk sapling (grid 4 blok, radius 32)'};
  const planted=[];
  for(const soilPos of spots){
    if(ctx.shouldStop()||have()===0) break;
    try{
      await withTimeout(gotoPosition(ctx,{x:soilPos.x,y:soilPos.y+1,z:soilPos.z},2),25000,'Jalan ke titik tanam');
      const sapling=ctx.bot.inventory.items().find((i)=>i.name===saplingName);
      if(!sapling) break;
      const soil=ctx.bot.blockAt(new Vec3(soilPos.x,soilPos.y,soilPos.z));
      const above=ctx.bot.blockAt(new Vec3(soilPos.x,soilPos.y+1,soilPos.z));
      if(!soil||!SAPLING_SOIL_NAMES.has(soil.name)) continue;
      if(above&&above.name!=='air'&&!SOFT_BLOCK_NAMES.has(above.name)) continue;
      await ctx.bot.equip(sapling,'hand');
      await ctx.bot.lookAt(new Vec3(soilPos.x+0.5,soilPos.y+1,soilPos.z+0.5),true);
      await withTimeout(ctx.bot.placeBlock(soil,new Vec3(0,1,0)),8000,'Menanam sapling');
      await sleep(400);
      const check=ctx.bot.blockAt(new Vec3(soilPos.x,soilPos.y+1,soilPos.z));
      if(check&&/_sapling$/.test(check.name)){
        planted.push({x:soilPos.x,y:soilPos.y+1,z:soilPos.z,type:woodType});
        ctx.store.event('task',`Sapling ${woodType} ditanam di ${soilPos.x} ${soilPos.y+1} ${soilPos.z}`);
      }
    }catch(error){
      ctx.store.event('warning',`Tanam sapling gagal di ${soilPos.x} ${soilPos.y+1} ${soilPos.z}: ${error.message}`);
    }
  }
  if(planted.length){
    ctx.store.setMemory('plantedSaplings',[...existing,...planted]);
    ctx.store.addStat('planted',planted.length);
  }
  return {planted,reason:planted.length?`menanam ${planted.length} sapling ${woodType}`:'sapling gagal ditanam di titik yang dipilih'};
}

// ---- Bersihkan pohon halaman base ----
function isBaseClearTarget(block, home, options={}){
  if(!block||!block.position||!isLogBlock(block)) return false;
  const pos=block.position;
  if(home&&horizontalDistance(pos,home)>(options.radius??32)) return false;
  if(isProtectedPosition(pos,options.protectedZones||[])) return false;
  // Shelter tanah/kasur/campfire dan chest bertumpuk tidak disentuh.
  if(pos.x>=8&&pos.x<=11&&pos.z>=-201&&pos.z<=-199) return false;
  if(Math.abs(pos.x-14)<=1&&Math.abs(pos.z+193)<=1) return false;
  return true;
}
function selectClearTarget(blocks, botPosition, home, options={}){
  const candidates=(blocks||[]).filter((b)=>isBaseClearTarget(b,home,options)&&!(options.exclude&&options.exclude.has(`${b.position.x},${b.position.y},${b.position.z}`)));
  candidates.sort((a,b)=>{
    const da=botPosition?botPosition.distanceTo(a.position):0;
    const db=botPosition?botPosition.distanceTo(b.position):0;
    const reachA=Math.abs(a.position.y-Math.floor(botPosition.y))<=4?0:1;
    const reachB=Math.abs(b.position.y-Math.floor(botPosition.y))<=4?0:1;
    return reachA-reachB||da-db||a.position.y-b.position.y;
  });
  return candidates[0]||null;
}
async function clearBaseTrees(ctx, radius=32){
  const home=ctx.store.memory.home||{x:9,y:69,z:-197};
  const zones=ensureDefaultProtectedZones(ctx.store);
  const exclude=new Set();
  let cleared=0; const byType={};
  // Scaffold untuk log melayang diambil dari storage bila inventory kosong.
  if(!chooseScaffoldItem(ctx.bot.inventory.items())){
    await withdrawFromStorage(ctx,[/_planks$/,'dirt','cobblestone'],64).catch(()=>0);
  }
  for(let round=0;round<400&&!ctx.shouldStop();round++){
    if(ctx.bot.health<=8){ await eatIfNeeded(ctx,true); if(ctx.bot.health<=8) break; }
    const positions=ctx.bot.findBlocks({matching:(b)=>isLogBlock(b),maxDistance:radius+16,count:128})||[];
    const blocks=positions.map((pos)=>ctx.bot.blockAt(pos)).filter(Boolean);
    const target=selectClearTarget(blocks,ctx.bot.entity.position,home,{radius,protectedZones:zones,exclude});
    if(!target) break;
    const key=`${target.position.x},${target.position.y},${target.position.z}`;
    try{
      await withTimeout(gotoPosition(ctx,target.position,2),25000,'Jalan ke pohon halaman').catch(()=>{});
      let fresh=ctx.bot.blockAt(target.position);
      if(!isBaseClearTarget(fresh,home,{radius,protectedZones:zones})){ exclude.add(key); continue; }
      // Naik scaffold bila log melayang di atas jangkauan.
      let guard=0;
      while(fresh&&ctx.bot.entity.position.distanceTo(fresh.position)>5&&fresh.position.y>Math.floor(ctx.bot.entity.position.y)+3&&guard<12){
        guard++;
        const scaffold=chooseScaffoldItem(ctx.bot.inventory.items());
        const below=ctx.bot.blockAt(toVec3(ctx.bot.entity.position).offset(0,-1,0));
        if(!scaffold||!below) break;
        await ctx.bot.equip(scaffold,'hand');
        await ctx.bot.lookAt(ctx.bot.entity.position.offset(0,-1,0),true);
        ctx.bot.setControlState('jump',true);
        await sleep(300);
        try{ await withTimeout(ctx.bot.placeBlock(below,new Vec3(0,1,0)),5000,'Scaffold pohon halaman'); recordScaffold(ctx,below.offset(0,1,0),scaffold.name); }catch{ break; }
        finally{ try{ctx.bot.clearControlStates();}catch{} }
        await sleep(350);
        fresh=ctx.bot.blockAt(target.position);
      }
      fresh=ctx.bot.blockAt(target.position);
      if(!fresh||!isLogBlock(fresh)){ exclude.add(key); continue; }
      await equipByRank(ctx,[/netherite_axe$/, /diamond_axe$/, /iron_axe$/, /stone_axe$/, /golden_axe$/, /wooden_axe$/, /_axe$/]).catch(()=>null);
      await ctx.bot.lookAt(fresh.position.offset(0.5,0.5,0.5),true);
      await withTimeout(ctx.bot.dig(fresh),30000,'Menebang pohon halaman');
      cleared++; byType[fresh.name]=(byType[fresh.name]||0)+1;
      await sleep(250);
      await collectDrops(ctx,6).catch(()=>0);
    }catch(error){
      exclude.add(key);
      ctx.store.event('warning',`Clear pohon gagal di ${key}: ${error.message}`);
      if(exclude.size>=40) break;
    }
  }
  // Turun/kembali ke dekat chest dengan hati-hati.
  try{ await withTimeout(gotoPosition(ctx,{x:14,y:69,z:-193},2),60000,'Kembali ke chest'); }catch{ /* posisi dilaporkan apa adanya */ }
  ctx.store.event('task',`Clear pohon halaman selesai: ${cleared} log (${JSON.stringify(byType)}), gagal ${exclude.size}`);
  return {cleared,byType,failed:exclude.size,position:{x:ctx.bot.entity.position.x,y:ctx.bot.entity.position.y,z:ctx.bot.entity.position.z}};
}


// ---- Ratakan halaman base (flatten) ----
// Konvensi ketinggian base: posisi kaki bot y69, sehingga permukaan tanah
// yang rata adalah blok penuh pada y68 dengan ruang kosong pada y69 (kaki)
// dan y70 (kepala). Lubang/ambles pada y68 diisi dirt saja, tidak memakai
// cobblestone, planks, atau blok lain; tonjolan tanah/rumput pada y69 ke
// atas digali dari yang tertinggi. Log, blok bangunan, chest, kasur,
// campfire, sapling, dan blok padat bukan tanah tidak pernah digali: kolom
// yang memuatnya dilewati. Penggalian tidak pernah menyentuh y68 ke bawah,
// jadi flatten tidak membuat lubang baru.
//
// Dirt isian TIDAK boleh berasal dari galian sekitar base: stok isian
// hanya dirt yang sudah ada di inventory saat flatten dimulai ditambah
// dirt yang diambil dari chest/storage, yaitu dirt yang dibawa dari jauh
// (misalnya hasil `gather dirt`). Tonjolan halaman tetap diratakan
// seperlunya, tetapi drop dirt-nya diabaikan (tidak dikumpulkan) dan tidak
// menambah stok isian putaran yang sama, walaupun drop itu tidak sengaja
// terambil saat bot berjalan melewatinya. Kekurangan dirt dilaporkan apa
// adanya; lubang tersisa dibiarkan sampai ada dirt dari jauh.
const FLATTEN_GROUND_Y = 68;
const FLATTEN_FEET_Y = 69;
const FLATTEN_SCAN_TOP_Y = 80;
const FLATTEN_BEE_ZONES = [
  { x: -7, y: 69, z: -201, radius: 8, label: 'pohon sarang lebah' },
  { x: -16, y: 70, z: -221, radius: 8, label: 'sarang lebah kedua' },
];
const FLATTEN_CHEST_COLUMN = { x: 14, z: -193 };
const FLATTEN_SHELTER_AREA = { minX: 8, maxX: 11, minZ: -201, maxZ: -199 };
const FLATTEN_DIG_NAMES = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'moss_block', 'mud', 'clay', 'sand', 'red_sand', 'gravel',
]);
const FLATTEN_SOFT_NAMES = new Set([
  ...SOFT_BLOCK_NAMES, 'snow_layer', 'grass', 'fern', 'large_fern',
]);
function parseFlattenArgs(args = []) {
  const raw = Number(args[0]);
  const radius = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 16;
  return { radius: Math.max(4, Math.min(32, radius)) };
}
function isFlattenExcludedColumn(x, z, options = {}) {
  if (x === FLATTEN_CHEST_COLUMN.x && z === FLATTEN_CHEST_COLUMN.z) return true;
  const shelter = FLATTEN_SHELTER_AREA;
  if (x >= shelter.minX && x <= shelter.maxX && z >= shelter.minZ && z <= shelter.maxZ) return true;
  const zones = [...FLATTEN_BEE_ZONES, ...(options.protectedZones || [])];
  for (const zone of zones) {
    const r = zone.radius ?? 8;
    const dx = x - zone.x; const dz = z - zone.z;
    if (dx * dx + dz * dz <= r * r) return true;
  }
  for (const column of options.excludeColumns || []) {
    if (column && x === Math.floor(column.x) && z === Math.floor(column.z)) return true;
  }
  return false;
}
function isFlattenSolid(block) {
  if (!block || block.name === 'air') return false;
  if (block.boundingBox) return block.boundingBox === 'block';
  return !FLATTEN_SOFT_NAMES.has(block.name) && !['water', 'lava'].includes(block.name);
}
function isFlattenDigBlock(block) {
  return Boolean(block && (FLATTEN_DIG_NAMES.has(block.name) || FLATTEN_SOFT_NAMES.has(block.name)));
}
function planFlattenColumn(blockAt, x, z, options = {}) {
  const groundY = options.groundY ?? FLATTEN_GROUND_Y;
  const feetY = groundY + 1;
  const topY = options.topY ?? FLATTEN_SCAN_TOP_Y;
  if (isFlattenExcludedColumn(x, z, options)) {
    return { action: null, x, z, reason: 'kolom terlindungi (chest, shelter, atau zona lebah)' };
  }
  const ground = blockAt({ x, y: groundY, z });
  if (!ground) return { action: null, x, z, reason: 'blok belum termuat' };
  const protrusions = [];
  for (let y = feetY; y <= topY; y += 1) {
    const block = blockAt({ x, y, z });
    if (!block) return { action: null, x, z, reason: 'blok belum termuat' };
    if (block.name === 'air') continue;
    if (isFlattenDigBlock(block)) { protrusions.push(block); continue; }
    // Log, daun, chest, kasur, campfire, sapling, planks, dan blok bangunan
    // atau dekorasi lain: seluruh kolom dilewati agar tidak ada yang rusak.
    return { action: null, x, z, reason: `ada blok bukan tanah ${block.name} pada y${y}` };
  }
  const exclude = options.excludeKeys || new Set();
  const diggable = protrusions
    .filter((block) => !exclude.has(`dig:${x},${block.position.y},${z}`))
    .sort((a, b) => b.position.y - a.position.y);
  if (diggable.length) {
    const target = diggable[0];
    return {
      action: 'dig', x, z,
      position: { x, y: target.position.y, z },
      blockName: target.name,
      reason: `tonjolan ${target.name} di atas level y${groundY}`,
    };
  }
  if (protrusions.length) return { action: null, x, z, reason: 'tonjolan tersisa sudah gagal digali' };
  if (ground.name === 'lava' || isLeavesBlock(ground)
    || /(_slab|_stairs|_fence|_gate|_carpet|_door|trapdoor|_bed|chest|barrel|campfire|_sapling|_log|_leaves)$/.test(ground.name)
    || ['chest', 'trapped_chest', 'barrel', 'campfire', 'soul_campfire', 'crafting_table', 'furnace'].includes(ground.name)) {
    return { action: null, x, z, reason: `permukaan ${ground.name} pada y${groundY} dilewati` };
  }
  if (isFlattenSolid(ground)) return { action: null, x, z, reason: 'sudah rata' };
  // Air, air mengalir, salju tipis, atau tanaman lunak pada y68 berarti
  // lubang/ambles yang harus diisi sampai permukaan y68.
  if (exclude.has(`fill:${x},${groundY},${z}`)) {
    return { action: null, x, z, reason: 'pengisian sudah gagal' };
  }
  return {
    action: 'fill', x, z,
    position: { x, y: groundY, z },
    blockName: ground.name,
    reason: `lubang pada y${groundY} (${ground.name})`,
  };
}
function planFlattenArea(blockAt, center, radius = 16, options = {}) {
  const actions = [];
  let flat = 0; let skipped = 0; let columns = 0;
  const cx = Math.floor(center.x); const cz = Math.floor(center.z);
  for (let dx = -radius; dx <= radius; dx += 1) {
    for (let dz = -radius; dz <= radius; dz += 1) {
      if (dx * dx + dz * dz > radius * radius) continue;
      columns += 1;
      const plan = planFlattenColumn(blockAt, cx + dx, cz + dz, options);
      if (plan.action) actions.push(plan);
      else if (plan.reason === 'sudah rata') flat += 1;
      else skipped += 1;
    }
  }
  return {
    actions,
    dig: actions.filter((a) => a.action === 'dig').length,
    fill: actions.filter((a) => a.action === 'fill').length,
    flat, skipped, columns,
  };
}
// Pengisi lubang hanya dirt. Cobblestone, planks, dan blok lain tidak
// dipakai walaupun tersedia di inventory.
const FLATTEN_DIRT_YIELD_NAMES = new Set([
  'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
]);
function chooseFlattenFillItem(items) {
  return (items || []).find((i) => i && i.name === 'dirt' && i.count > 0) || null;
}
function flattenFillCount(items) {
  return (items || [])
    .filter((i) => i && i.name === 'dirt')
    .reduce((sum, i) => sum + i.count, 0);
}
// Sisa izin mengisi lubang pada putaran flatten yang sedang berjalan.
// Anggarannya hanya dirt inventory awal + dirt yang diambil dari chest
// dikurangi yang sudah terpasang. Dirt hasil galian tonjolan halaman
// sengaja tidak masuk hitungan ini, jadi bertambahnya dirt fisik di
// inventory karena drop galian tidak pernah membuka izin isian baru.
function flattenFillAllowance(state = {}) {
  const initial = Math.max(0, state.initial || 0);
  const withdrawn = Math.max(0, state.withdrawn || 0);
  const filled = Math.max(0, state.filled || 0);
  return Math.max(0, initial + withdrawn - filled);
}
function findFlattenPlacement(bot, target) {
  const directions = [
    new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0),
  ];
  for (const direction of directions) {
    const reference = bot.blockAt(target.plus(direction));
    if (!isSolid(reference)) continue;
    // Jangan menempelkan blok pada chest, kasur, campfire, atau meja kerja
    // agar interaksi blok tersebut tidak terpicu.
    if (isChestBlock(reference) || isBedBlock(reference)
      || /campfire$/.test(reference.name)
      || ['crafting_table', 'furnace', 'smoker', 'blast_furnace'].includes(reference.name)) continue;
    return { reference, face: direction.scaled(-1) };
  }
  return null;
}
async function flattenBaseYard(ctx, radius = 16) {
  const anchor = ctx.store.memory.home || { x: 9, y: FLATTEN_FEET_Y, z: -197 };
  const zones = ensureDefaultProtectedZones(ctx.store);
  const options = {
    protectedZones: zones,
    excludeColumns: [ctx.store.memory.storage, ctx.store.memory.spawnBed].filter(Boolean),
    excludeKeys: new Set(),
  };
  const blockAt = (pos) => ctx.bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
  let filled = 0; let dug = 0; let failed = 0;
  const filledBy = {}; const dugBy = {};
  let reason = 'selesai';
  // Anggaran isian dibekukan dari dirt inventory saat flatten dimulai
  // (dirt yang dibawa dari jauh) dan hanya bertambah oleh dirt yang
  // diambil dari chest/storage. Drop galian tonjolan halaman tidak pernah
  // menambah anggaran ini, jadi dirt fisik yang bertambah di tengah
  // putaran tidak bisa dipakai mengisi lubang pada putaran yang sama.
  const fillStockStart = flattenFillCount(ctx.bot.inventory.items());
  let fillStockWithdrawn = 0;
  let dugDirtNotCounted = 0;
  let chestDirtExhausted = false;
  const fillAllowance = () => flattenFillAllowance({
    initial: fillStockStart, withdrawn: fillStockWithdrawn, filled,
  });

  // Kekurangan anggaran isian hanya boleh ditutup dari chest/storage.
  // Yang dihitung adalah dirt yang benar-benar berpindah dari chest,
  // dibatasi selisih inventory agar drop galian yang tidak sengaja
  // terambil di perjalanan tidak ikut terhitung sebagai stok chest.
  const ensureDirt = async (needed) => {
    if (fillAllowance() >= needed) return true;
    if (chestDirtExhausted) return fillAllowance() > 0;
    const short = needed - fillAllowance();
    const before = flattenFillCount(ctx.bot.inventory.items());
    const taken = await withdrawFromStorage(ctx, ['dirt'], Math.min(1024, short)).catch(() => 0);
    const gained = Math.max(0, flattenFillCount(ctx.bot.inventory.items()) - before);
    fillStockWithdrawn += Math.min(taken, gained);
    if (taken === 0) chestDirtExhausted = true;
    return fillAllowance() > 0;
  };

  // Beberapa putaran: ratakan tonjolan seperlunya (drop-nya diabaikan,
  // bukan stok isian), lalu isi lubang sebatas anggaran dirt dari jauh,
  // dari tepi yang mempunyai blok referensi. Pemindaian ulang menangkap
  // kolom yang baru terbuka setelah putaran sebelumnya, misalnya lubang
  // di bawah tonjolan yang baru digali.
  for (let phase = 0; phase < 8 && !ctx.shouldStop(); phase += 1) {
    const plan = planFlattenArea(blockAt, anchor, radius, options);
    if (!plan.actions.length) { reason = 'halaman sudah rata pada area yang boleh disentuh'; break; }
    let progress = 0;
    const digs = plan.actions.filter((a) => a.action === 'dig');
    const fills = plan.actions.filter((a) => a.action === 'fill');
    let dirtShortage = false;

    while (digs.length && !ctx.shouldStop()) {
      if (ctx.bot.health <= 8) { await eatIfNeeded(ctx, true); if (ctx.bot.health <= 8) { reason = 'health rendah'; break; } }
      const hostile = hostileNearby(ctx.bot, 7);
      if (hostile && ctx.bot.health <= 12) { reason = `mob hostile dekat (${hostile.name})`; break; }
      await eatIfNeeded(ctx);
      // Tonjolan diratakan yang terdekat dulu; tidak ada prioritas hasil
      // dirt karena drop galian halaman bukan stok isian.
      digs.sort((a, b) => ctx.bot.entity.position.distanceTo(new Vec3(a.position.x, a.position.y, a.position.z))
        - ctx.bot.entity.position.distanceTo(new Vec3(b.position.x, b.position.y, b.position.z)));
      const action = digs.shift();
      const key = `dig:${action.position.x},${action.position.y},${action.position.z}`;
      try {
        await withTimeout(gotoPosition(ctx, { x: action.x, y: FLATTEN_FEET_Y, z: action.z }, 2),
          25000, 'Jalan ke tonjolan halaman').catch(() => {});
        const fresh = ctx.bot.blockAt(new Vec3(action.position.x, action.position.y, action.position.z));
        const check = planFlattenColumn(blockAt, action.x, action.z, options);
        // Penjaga terakhir: hanya tonjolan di atas permukaan y68 yang
        // digali. Blok pada y68 ke bawah tidak disentuh agar flatten
        // tidak membuat lubang baru di halaman.
        if (!fresh || action.position.y <= FLATTEN_GROUND_Y
          || check.action !== 'dig' || check.position.y !== action.position.y) {
          options.excludeKeys.add(key); continue;
        }
        await equipByRank(ctx, [/netherite_shovel$/, /diamond_shovel$/, /iron_shovel$/,
          /stone_shovel$/, /golden_shovel$/, /wooden_shovel$/, /_shovel$/]).catch(() => null);
        await ctx.bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true);
        await withTimeout(ctx.bot.dig(fresh), 30000, 'Menggali tonjolan halaman');
        dug += 1; progress += 1;
        dugBy[fresh.name] = (dugBy[fresh.name] || 0) + 1;
        if (FLATTEN_DIRT_YIELD_NAMES.has(fresh.name)) dugDirtNotCounted += 1;
        await sleep(250);
        // Drop galian halaman sengaja tidak dikumpulkan: dirt isian
        // hanya dari inventory awal/chest yang dibawa dari jauh.
      } catch (error) {
        options.excludeKeys.add(key);
        failed += 1;
        if (failed === 1) ctx.store.event('warning', `Flatten gagal menggali di ${key}: ${error.message} (kegagalan berikutnya diringkas)`);
        try { ctx.bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
      }
    }
    if (reason !== 'selesai') break;
    // Kekurangan anggaran isian diambil dari chest/storage sebelum mulai
    // mengisi lubang; galian tonjolan tidak menutup kekurangan ini.
    if (fills.length) await ensureDirt(fills.length);

    while (fills.length && !ctx.shouldStop()) {
      if (ctx.bot.health <= 8) { await eatIfNeeded(ctx, true); if (ctx.bot.health <= 8) { reason = 'health rendah'; break; } }
      const hostile = hostileNearby(ctx.bot, 7);
      if (hostile && ctx.bot.health <= 12) { reason = `mob hostile dekat (${hostile.name})`; break; }
      await eatIfNeeded(ctx);
      // Anggaran habis berarti berhenti mengisi walaupun dirt fisik di
      // inventory masih ada dari drop galian halaman.
      if (fillAllowance() <= 0) { dirtShortage = true; break; }
      if (!chooseFlattenFillItem(ctx.bot.inventory.items())) {
        // Anggaran masih ada tetapi dirt fisiknya hilang (misalnya
        // terpakai scaffold pathfinder): ambil pengganti dari chest
        // tanpa menambah anggaran, lalu periksa lagi.
        const before = flattenFillCount(ctx.bot.inventory.items());
        const taken = await withdrawFromStorage(ctx, ['dirt'], fillAllowance()).catch(() => 0);
        if (taken === 0 || flattenFillCount(ctx.bot.inventory.items()) <= before) {
          dirtShortage = true; break;
        }
      }
      // Isi dari lubang terdekat yang mempunyai blok referensi penempatan;
      // lubang tengah yang belum mempunyai referensi menunggu tepi terisi.
      fills.sort((a, b) => ctx.bot.entity.position.distanceTo(new Vec3(a.position.x, a.position.y, a.position.z))
        - ctx.bot.entity.position.distanceTo(new Vec3(b.position.x, b.position.y, b.position.z)));
      const index = fills.findIndex((a) => findFlattenPlacement(ctx.bot,
        new Vec3(a.position.x, a.position.y, a.position.z)));
      if (index === -1) break;
      const [action] = fills.splice(index, 1);
      const key = `fill:${action.position.x},${action.position.y},${action.position.z}`;
      const target = new Vec3(action.position.x, action.position.y, action.position.z);
      try {
        await withTimeout(gotoPosition(ctx, { x: action.x, y: FLATTEN_FEET_Y, z: action.z }, 2),
          25000, 'Jalan ke lubang halaman').catch(() => {});
        // Bot tidak boleh berdiri di kolom yang akan diisi.
        const feet = toVec3(ctx.bot.entity.position);
        if (feet.x === action.x && feet.z === action.z && feet.y <= FLATTEN_FEET_Y) {
          let steppedOut = false;
          for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const stand = new Vec3(action.x + dx, FLATTEN_FEET_Y, action.z + dz);
            if (!isSafeStand(ctx.bot, stand)) continue;
            await withTimeout(gotoPosition(ctx, stand, 0), 10000, 'Keluar dari lubang halaman').catch(() => {});
            const now = toVec3(ctx.bot.entity.position);
            if (!(now.x === action.x && now.z === action.z)) { steppedOut = true; break; }
          }
          if (!steppedOut) { options.excludeKeys.add(key); failed += 1; continue; }
        }
        const check = planFlattenColumn(blockAt, action.x, action.z, options);
        if (check.action !== 'fill') { options.excludeKeys.add(key); continue; }
        const item = chooseFlattenFillItem(ctx.bot.inventory.items());
        const placement = findFlattenPlacement(ctx.bot, target);
        if (!item || !placement) { options.excludeKeys.add(key); failed += 1; continue; }
        await ctx.bot.equip(item, 'hand');
        await ctx.bot.lookAt(target.offset(0.5, 0.5, 0.5), true);
        await withTimeout(ctx.bot.placeBlock(placement.reference, placement.face),
          10000, 'Mengisi lubang halaman');
        await sleep(250);
        const placed = ctx.bot.blockAt(target);
        if (!isFlattenSolid(placed)) throw new Error('blok pengisi tidak terpasang');
        filled += 1; progress += 1;
        filledBy[item.name] = (filledBy[item.name] || 0) + 1;
      } catch (error) {
        options.excludeKeys.add(key);
        failed += 1;
        if (failed === 1) ctx.store.event('warning', `Flatten gagal mengisi di ${key}: ${error.message} (kegagalan berikutnya diringkas)`);
        try { ctx.bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
      }
    }
    if (reason !== 'selesai') break;
    if (dirtShortage) {
      // Anggaran dirt dari jauh habis. Tonjolan yang masih tersisa tetap
      // diratakan pada putaran berikutnya, tetapi hasil galiannya tidak
      // menjadi stok isian. Bila tidak ada tonjolan lagi, kekurangan dirt
      // dilaporkan apa adanya dan lubang tersisa dibiarkan.
      const next = planFlattenArea(blockAt, anchor, radius, options);
      if (next.dig === 0) {
        reason = `dirt isian habis: kekurangan ${next.fill} dirt dari inventory/chest untuk lubang tersisa (drop galian halaman tidak dipakai; ambil dirt jauh dengan gather dirt)`;
        break;
      }
      if (progress === 0) {
        reason = `dirt isian habis: kekurangan ${next.fill} dirt dari inventory/chest untuk lubang tersisa (drop galian halaman tidak dipakai; ambil dirt jauh dengan gather dirt)`;
        break;
      }
      continue;
    }
    if (progress === 0) { reason = 'tidak ada kemajuan; sisa kolom gagal dijangkau atau tanpa blok referensi'; break; }
  }
  if (ctx.shouldStop() && reason === 'selesai') reason = 'dihentikan';
  const remaining = planFlattenArea(blockAt, anchor, radius, options);
  if (filled) ctx.store.addStat('flattenFilled', filled);
  if (dug) ctx.store.addStat('flattenDug', dug);
  try { await withTimeout(gotoPosition(ctx, { x: 14, y: FLATTEN_FEET_Y, z: -193 }, 2), 60000, 'Kembali ke chest'); } catch { /* posisi dilaporkan apa adanya */ }
  const pos = ctx.bot.entity.position;
  ctx.store.event('task', `Flatten halaman radius ${radius} selesai: diisi ${filled} ${JSON.stringify(filledBy)} dari stok dirt jauh (inventory awal ${fillStockStart} + chest ${fillStockWithdrawn}), digali ${dug} ${JSON.stringify(dugBy)} (drop dirt galian ${dugDirtNotCounted} tidak dihitung stok isian), gagal ${failed}, sisa isi ${remaining.fill}, sisa gali ${remaining.dig} (${reason})`);
  return {
    radius, groundY: FLATTEN_GROUND_Y, feetY: FLATTEN_FEET_Y,
    filled, dug, filledBy, dugBy, failed,
    fillStockStart, fillStockWithdrawn,
    fillAllowanceRemaining: fillAllowance(),
    dugDirtNotCounted,
    remainingFill: remaining.fill, remainingDig: remaining.dig,
    flat: remaining.flat, skipped: remaining.skipped, reason,
    position: { x: pos.x, y: pos.y, z: pos.z },
  };
}

async function followPlayer(ctx, username) {
  const player = ctx.bot.players[username];
  if (!player || !player.entity) throw new Error(`Player ${username} tidak terlihat.`);
  ctx.bot.pathfinder.setGoal(new goals.GoalFollow(player.entity, 2), true);
  ctx.store.event('task', `Follow ${username}`);
}

async function collectDrops(ctx, radius = 6) {
  let collected = 0;
  for (let attempt = 0; attempt < 12 && !ctx.shouldStop(); attempt += 1) {
    const drop = ctx.bot.nearestEntity((entity) => {
      return entity.kind === 'Drops' && ctx.bot.entity.position.distanceTo(entity.position) <= radius;
    });
    if (!drop) break;
    try {
      await ctx.bot.pathfinder.goto(new goals.GoalNear(
        Math.floor(drop.position.x),
        Math.floor(drop.position.y),
        Math.floor(drop.position.z),
        1,
      ));
      collected += 1;
      await sleep(250);
    } catch {
      break;
    }
  }
  return collected;
}

async function equipBestTool(ctx, block) {
  // Tool dipilih per material blok (tier terbaik dulu: netherite > diamond
  // > iron > stone > golden > wooden), di-equip, lalu heldItem diverifikasi.
  // Kegagalan equip tidak ditelan: pemanggil tahu bot tidak memegang tool.
  const tool = cellActions.chooseToolForBlock(block ? block.name : '', ctx.bot.inventory.items());
  if (!tool) return null;
  const equipped = await cellActions.equipVerified(ctx, tool.name);
  ctx.store.event('task', `Equip ${equipped.name} untuk ${block ? block.name : '-'}`);
  return equipped.name;
}
async function digVerified(ctx, pos, timeoutMs = 12000) {
  const block = ctx.bot.blockAt(pos);
  if (!block || ['air', 'cave_air', 'void_air'].includes(block.name)) return true;
  const result = await cellActions.digCell(ctx, pos, {
    timeoutMs,
    maxAttempts: 2,
    // Blok yang panennya butuh tool wajib memakai tool; daun/tanaman lunak
    // boleh tangan kosong bila shears tidak ada.
    allowHand: !cellActions.requiresToolForBlock(block.name),
    isProtected: (p) => isProtectedPosition(p, ensureDefaultProtectedZones(ctx.store)),
  });
  if (!result.ok) {
    ctx.store.event('warning', `Dig ${block.name} di ${pos.x},${pos.y},${pos.z} gagal: ${result.status} (${result.reason || '-'}) tool=${result.tool || '-'}`);
  }
  return result.ok;
}

async function openAndEmptyChest(ctx, block) {
  await gotoPosition(ctx, block.position, 2);
  await ctx.bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
  const chest = await ctx.bot.openChest(block);
  try {
    for (const item of chest.containerItems()) {
      if (ctx.shouldStop()) break;
      try {
        await chest.withdraw(item.type, item.metadata, item.count, item.nbt);
      } catch (error) {
        ctx.store.event('warning', `Gagal mengambil ${item.name} dari chest: ${error.message}`);
        break;
      }
    }
  } finally {
    chest.close();
  }
}

function hostileNearby(bot, radius = 7) {
  return bot.nearestEntity((entity) => {
    return entity.kind === 'Hostile mobs'
      && bot.entity.position.distanceTo(entity.position) <= radius;
  });
}

async function retreatHome(ctx) {
  const home = ctx.store.memory.home;
  if (home) await gotoPosition(ctx, home, 1);
}

async function eatIfNeeded(ctx, force = false) {
  if (!force && ctx.bot.food > 14) return false;
  const food = chooseFoodItem(ctx.bot.inventory.items(), ctx.bot.food);
  if (!food) return false;
  await ctx.bot.equip(food, 'hand');
  await ctx.bot.consume();
  ctx.store.event('task', `Makan ${food.name}`);
  return true;
}

async function depositInventory(ctx, category = null) {
  const storage = ctx.store.memory.storage;
  if (!storage) throw new Error('Posisi storage belum diatur. Gunakan perintah findchest atau setstorage x y z.');
  const chestBlock = ctx.bot.blockAt(toVec3(storage));
  if (!chestBlock || !['chest', 'trapped_chest', 'barrel'].includes(chestBlock.name)) {
    throw new Error('Blok storage tidak ditemukan di koordinat tersimpan.');
  }
  await gotoPosition(ctx, storage, 2);
  await ctx.bot.lookAt(chestBlock.position.offset(0.5, 0.5, 0.5), true);
  const chest = await ctx.bot.openChest(chestBlock);
  let deposited = 0;
  try {
    const counts = inventoryCounts(inventoryItems(ctx.bot));
    for (const item of [...ctx.bot.inventory.items()]) {
      if (ctx.shouldStop()) break;
      if (category !== 'all' && KEEP_PATTERNS.some((pattern) => pattern.test(item.name))) continue;
      const isFood = FOOD_NAMES.has(item.name) || MEAT_NAMES.has(item.name);
      if (category === 'food' && !isFood) continue;
      if (category === 'items' && isFood) continue;
      let keep = 0;
      if (category !== 'all' && FOOD_NAMES.has(item.name) && category !== 'food') keep = ctx.config.behavior.keepFood || 8;
      if (category !== 'all' && SCAFFOLD_NAMES.includes(item.name)) keep = ctx.config.behavior.keepScaffold || 32;
      const amount = Math.min(item.count, Math.max(0, (counts[item.name] || 0) - keep));
      if (amount <= 0) continue;
      try {
        await chest.deposit(item.type, item.metadata, amount, item.nbt);
        counts[item.name] -= amount;
        deposited += amount;
      } catch (error) {
        ctx.store.event('warning', `Deposit ${item.name} berhenti: ${error.message}`);
        break;
      }
    }
  } finally {
    chest.close();
  }
  ctx.store.addStat('deposited', deposited);
  ctx.store.event('task', `Deposit selesai: ${deposited} item`);
  return deposited;
}

async function ownChestDeposit(ctx) {
  const home = ctx.store.memory.home || { x: 9, y: 69, z: -197 };
  const userChest = { x: 14, y: 69, z: -193 };
  if (!ctx.bot.inventory.items().some((i) => i.name === 'chest')) {
    await craftItem(ctx, 'chest', 1);
  }
  await gotoPosition(ctx, home, 2);
  let spot = null;
  for (let r = 2; r <= 8 && !spot; r += 1) {
    for (let dx = -r; dx <= r && !spot; dx += 1) {
      for (let dz = -r; dz <= r && !spot; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = home.x + dx; const z = home.z + dz;
        if (Math.abs(x - userChest.x) <= 1 && Math.abs(z - userChest.z) <= 1) continue;
        if (x >= 7 && x <= 12 && z >= -202 && z <= -198) continue;
        if (isProtectedPosition(new Vec3(x, home.y, z), ensureDefaultProtectedZones(ctx.store))) continue;
        for (let y = home.y - 2; y <= home.y + 2; y += 1) {
          const below = ctx.bot.blockAt(new Vec3(x, y - 1, z));
          const at = ctx.bot.blockAt(new Vec3(x, y, z));
          const above = ctx.bot.blockAt(new Vec3(x, y + 1, z));
          if (isSolid(below) && at && at.name === 'air' && above && above.name === 'air') {
            spot = new Vec3(x, y, z); break;
          }
        }
      }
    }
  }
  if (!spot) throw new Error('Tidak ada titik kosong dekat base untuk chest bot.');
  await gotoPosition(ctx, spot, 2);
  const chestItem = ctx.bot.inventory.items().find((i) => i.name === 'chest');
  if (!chestItem) throw new Error('Chest tidak ada di inventory setelah craft.');
  const placement = findPlacement(ctx.bot, spot);
  if (!placement) throw new Error('Tidak ada blok penopang untuk memasang chest bot.');
  await ctx.bot.equip(chestItem, 'hand');
  await ctx.bot.lookAt(spot.offset(0.5, 0.5, 0.5), true);
  await withTimeout(ctx.bot.placeBlock(placement.reference, placement.face), 6000, 'Pasang chest bot');
  await sleep(600);
  const placed = ctx.bot.blockAt(spot);
  if (!placed || placed.name !== 'chest') throw new Error(`Chest bot gagal terpasang di ${spot.x} ${spot.y} ${spot.z}.`);
  ctx.store.setMemory('botStorage', { x: spot.x, y: spot.y, z: spot.z });
  const before = inventoryCounts(inventoryItems(ctx.bot));
  await ctx.bot.lookAt(spot.offset(0.5, 0.5, 0.5), true);
  const chest = await ctx.bot.openChest(placed);
  let deposited = 0;
  try {
    for (const item of [...ctx.bot.inventory.items()]) {
      try {
        await chest.deposit(item.type, item.metadata, item.count, item.nbt);
        deposited += item.count;
      } catch (error) {
        ctx.store.event('warning', `Deposit chest bot ${item.name} berhenti: ${error.message}`);
        break;
      }
    }
  } finally { chest.close(); }
  ctx.store.addStat('deposited', deposited);
  const remaining = inventoryCounts(inventoryItems(ctx.bot));
  return { position: { x: spot.x, y: spot.y, z: spot.z }, deposited, before, remaining };
}

function safeStandPositions(bot, target) {
  const offsets = [
    [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1],
    [1, 1, 1], [1, 1, -1], [-1, 1, 1], [-1, 1, -1],
    [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    [2, 1, 0], [-2, 1, 0], [0, 1, 2], [0, 1, -2],
  ];
  return offsets
    .map(([x, y, z]) => target.offset(x, y, z))
    .filter((position) => isSafeStand(bot, position))
    .sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b));
}

async function mineOneBlock(ctx, count = 64) {
  const saved = ctx.store.memory.oneBlock;
  if (!saved) throw new Error('Koordinat OneBlock belum diatur. Gunakan perintah setoneblock x y z.');
  const target = toVec3(saved);
  if (isProtectedPosition(target, ensureDefaultProtectedZones(ctx.store))) {
    throw new Error('Koordinat OneBlock berada di zona terlindungi; mining ditolak.');
  }
  let mined = 0;
  let emptyWaits = 0;

  while (mined < count && !ctx.shouldStop()) {
    const hostile = hostileNearby(ctx.bot, 6);
    if (hostile && ctx.bot.health <= 12) {
      ctx.store.event('warning', `Mob hostile dekat (${hostile.name}), mundur ke home`);
      await retreatHome(ctx);
      await sleep(3000);
      continue;
    }

    await eatIfNeeded(ctx);
    const block = ctx.bot.blockAt(target);
    if (!block || block.name === 'air') {
      emptyWaits += 1;
      if (emptyWaits > 40) throw new Error('Blok OneBlock tidak muncul kembali; koordinat mungkin salah.');
      await sleep(250);
      continue;
    }
    emptyWaits = 0;

    const stands = safeStandPositions(ctx.bot, target);
    if (stands.length === 0) {
      throw new Error('Tidak ada posisi berdiri aman di sekitar OneBlock. Perluas platform terlebih dahulu.');
    }
    const current = ctx.bot.entity.position.floored();
    if (!stands.some((position) => position.equals(current))) {
      await gotoPosition(ctx, stands[0], 0);
    }

    const freshBlock = ctx.bot.blockAt(target);
    if (!freshBlock || freshBlock.name === 'air') continue;

    if (['chest', 'trapped_chest', 'barrel'].includes(freshBlock.name)) {
      ctx.store.event('task', 'Chest muncul dari OneBlock, mengambil isinya');
      await openAndEmptyChest(ctx, freshBlock);
      await equipBestTool(ctx, freshBlock);
      await ctx.bot.dig(freshBlock);
    } else {
      await equipBestTool(ctx, freshBlock);
      await ctx.bot.lookAt(target.offset(0.5, 0.5, 0.5), true);
      await ctx.bot.dig(freshBlock);
    }

    mined += 1;
    ctx.store.addStat('mined', 1);
    await sleep(350);
    await collectDrops(ctx, 5);

    const used = ctx.bot.inventory.items().length;
    if (used >= (ctx.config.behavior.inventoryDepositAt || 32) && ctx.store.memory.storage) {
      await depositInventory(ctx);
    }
  }

  ctx.store.event('task', `Mining OneBlock selesai: ${mined} blok`);
  return mined;
}

function findPlacement(bot, target) {
  const directions = [
    new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, 1, 0),
  ];
  for (const direction of directions) {
    const referencePosition = target.plus(direction);
    const reference = bot.blockAt(referencePosition);
    if (isSolid(reference)) {
      return { reference, face: direction.scaled(-1) };
    }
  }
  return null;
}


// ---- Compiler blueprint + audit + repair (pola @bedboo/agent) ----
// Blueprint dikompilasi sebelum bot bergerak: placements berurutan yang
// tertopang, sel air wajib kosong, checks, materials, dan bounds. Blok
// tanpa penopang, di luar fondasi, atau tanaman di dalam footprint ditolak
// saat kompilasi, bukan ditemukan setelah scaffold terbentuk.
function compileHouseBlueprint(blocks = modernHousePlan()) {
  const plannedAir = [];
  for (let z = -172; z <= -168; z += 1) plannedAir.push({ x: -22, y: 75, z });
  for (let z = -177; z <= -173; z += 1) plannedAir.push({ x: -22, y: 80, z });
  return blueprintCompiler.compileBlockList(
    blocks.map((b) => ({ ...b, zone: b.phase === 'garden' ? 'garden' : undefined })),
    {
      absolute: true,
      groundY: HOUSE.floorY,
      foundationBounds: viewAudit.FOUNDATION_BOUNDS,
      footprint: { x0: HOUSE.x0, x1: HOUSE.x1, y0: 71, y1: 84, z0: HOUSE.z0, z1: HOUSE.z1 },
      allowOutsideZones: ['garden'],
      gardenZone: 'garden',
      plannedAir,
      ceilingLayers: [
        { y: 75, bounds: { x0: HOUSE.x0, x1: HOUSE.x1, z0: HOUSE.z0, z1: HOUSE.z1 } },
        { y: 80, bounds: { x0: HOUSE.x0, x1: HOUSE.x1, z0: HOUSE.z0, z1: HOUSE.z1 } },
        { y: 84, bounds: { x0: HOUSE.x0 - 1, x1: HOUSE.x1 + 1, z0: HOUSE.z0 - 1, z1: -177 } },
      ],
    },
  );
}
function cellsForCompiled(ctx, compiled) {
  const cells = [];
  const seen = new Set();
  const push = (pos) => {
    const key = `${pos.x},${pos.y},${pos.z}`;
    if (seen.has(key)) return;
    seen.add(key);
    const block = ctx.bot.blockAt(new Vec3(pos.x, pos.y, pos.z));
    if (block) cells.push({ x: pos.x, y: pos.y, z: pos.z, name: block.name || 'air' });
  };
  for (const check of compiled.checks) push(check);
  for (const air of compiled.air) push(air);
  return cells;
}
function auditCompiledNow(ctx, compiled) {
  return blueprintCompiler.auditCompiled(compiled, cellsForCompiled(ctx, compiled), {
    scaffoldLedger: scaffoldLedger(ctx.store),
  });
}
// Repair terbatas: audit, bongkar yang salah/ekstra, pasang yang hilang,
// audit ulang. Maksimal 3 putaran; mismatch tersisa dilaporkan apa adanya.
async function repairCompiled(ctx, compiled, placeFn, options = {}) {
  const maxRounds = options.maxRounds ?? 3;
  let audit = auditCompiledNow(ctx, compiled);
  const rounds = [];
  for (let round = 1; round <= maxRounds && !ctx.shouldStop(); round += 1) {
    const plan = blueprintCompiler.repairPlan(audit);
    const digs = plan.filter((a) => a.action === 'dig');
    const places = plan.filter((a) => a.action === 'place');
    if (!digs.length && !places.length) break;
    let dug = 0; let placed = 0; let failed = 0;
    for (const entry of digs) {
      if (ctx.shouldStop()) break;
      if (isAuditDigProtected(ctx, entry, entry.name)) { failed += 1; continue; }
      const result = await digBlockAt(ctx, entry, { fast: true }).catch(() => 'failed');
      if (result === 'removed' || result === 'absent') dug += 1; else failed += 1;
    }
    for (const entry of places) {
      if (ctx.shouldStop()) break;
      const target = { x: entry.x, y: entry.y, z: entry.z, name: entry.name || (entry.names || [])[0], phase: entry.phase };
      const result = await placeFn(ctx, target).catch(() => 'failed');
      if (result === 'placed' || result === 'already') placed += 1; else failed += 1;
    }
    const before = audit.mismatches ? audit.mismatches.length
      : (audit.missing.length + audit.wrong.length + audit.airFilled.length);
    audit = auditCompiledNow(ctx, compiled);
    const after = audit.mismatches ? audit.mismatches.length
      : (audit.missing.length + audit.wrong.length + audit.airFilled.length);
    rounds.push({ round, dug, placed, failed, mismatchBefore: before, mismatchAfter: after });
    ctx.store.event('task', `Repair putaran ${round}: bongkar ${dug}, pasang ${placed}, gagal ${failed}, mismatch ${before} -> ${after}`);
    if (!after) break;
  }
  return { audit, rounds };
}

async function placeBlueprintBlock(ctx, target, itemName) {
  const result = await cellActions.placeCell(ctx, { x: target.x, y: target.y, z: target.z, name: itemName }, {
    item: itemName === 'water' ? 'water_bucket' : itemName,
    gotoStand: async (stand) => { await gotoPosition(ctx, stand, 1); },
    isProtected: (pos) => isProtectedPosition(pos, ensureDefaultProtectedZones(ctx.store)),
  });
  if (result.status === 'no-item') return 'missing';
  return result.status;
}

async function buildBlueprint(ctx, blueprintId, origin) {
  const blueprint = getBlueprint(blueprintId);
  if (!blueprint) throw new Error(`Blueprint tidak dikenal: ${blueprintId}`);
  const base = toVec3(origin || ctx.store.memory.home);
  if (!base) throw new Error('Origin blueprint belum diatur. Gunakan sethome x y z atau beri koordinat.');

  const missing = missingMaterials(blueprint, inventoryCounts(inventoryItems(ctx.bot)));
  if (Object.keys(missing).length > 0) {
    const detail = Object.entries(missing).map(([name, amount]) => `${name} x${amount}`).join(', ');
    throw new Error(`Material belum cukup: ${detail}`);
  }

  const absoluteBlueprint = blueprint.blocks.map((entry) => ({
    x: base.x + entry.offset.x, y: base.y + entry.offset.y, z: base.z + entry.offset.z, name: entry.name,
  }));
  // Kompilasi menolak blueprint tanpa penopang sebelum bot bergerak.
  const compiled = blueprintCompiler.compileBlockList(absoluteBlueprint, {
    absolute: true, groundY: Math.min(...absoluteBlueprint.map((b) => b.y)) - 1,
  });
  ctx.store.setMemory('activeBlueprint', { id: blueprint.id, origin: { x: base.x, y: base.y, z: base.z }, blocks: absoluteBlueprint });
  const report = { placed: 0, already: 0, occupied: 0, missing: 0, noReference: 0, failed: 0, rejected: 0, unverified: 0, unreachable: 0 };
  for (const placement of compiled.placements) {
    if (ctx.shouldStop()) break;
    const entry = { name: placement.name };
    const target = new Vec3(placement.x, placement.y, placement.z);
    const check = viewAudit.verifyBlueprintPlacement(absoluteBlueprint, { x: target.x, y: target.y, z: target.z, name: entry.name });
    if (!check.ok) { report.rejected += 1; ctx.store.event('warning', `Pasang ditolak: ${check.reason}`); continue; }
    if (isProtectedPosition(target, ensureDefaultProtectedZones(ctx.store))) { report.occupied += 1; continue; }
    try {
      const result = await placeBlueprintBlock(ctx, target, entry.name);
      if (result === 'placed') {
        report.placed += 1;
        ctx.store.addStat('built', 1);
      } else if (result === 'already') report.already += 1;
      else if (result === 'occupied') report.occupied += 1;
      else if (result === 'missing') report.missing += 1;
      else if (result === 'no-reference') report.noReference += 1;
      else if (result === 'unverified') report.unverified += 1;
      else if (result === 'unreachable' || result === 'entity-blocked') report.unreachable += 1;
      else if (result === 'rejected' || result === 'stopped') report.rejected += 1;
    } catch (error) {
      report.failed += 1;
      ctx.store.event('warning', `Gagal memasang ${entry.name} di ${target}: ${error.message}`);
    }
    await sleep(120);
  }
  const repair = await repairCompiled(ctx, compiled,
    (c, t) => placeBlueprintBlock(c, new Vec3(t.x, t.y, t.z), t.name));
  report.repairRounds = repair.rounds;
  report.verified = repair.audit.present.length;
  report.checks = compiled.checks.length;
  report.mismatches = repair.audit.missing.length + repair.audit.wrong.length + repair.audit.airFilled.length;
  report.scaffoldCleanup = await cleanupScaffoldLedger(ctx).catch((e) => ({ remaining: scaffoldLedger(ctx.store).length, error: e.message }));
  ctx.store.event('task', `Build ${blueprint.id} selesai: ${JSON.stringify(report)}`);
  return report;
}

async function huntAnimals(ctx, count = 5) {
  const radius = Math.max(96, ctx.config.behavior.huntRadius || 96);
  const perAnimalTimeoutMs = ctx.config.behavior.huntTimeoutMs || 90000;
  const failedIds = new Set();
  const meatBefore = meatCount(ctx.bot);
  let killed = 0;
  let reason = 'selesai';
  let expanded = false;
  const startPos = ctx.bot.entity.position.clone ? ctx.bot.entity.position.clone() : { ...ctx.bot.entity.position };

  try {
    while (killed < count && !ctx.shouldStop()) {
      if (ctx.bot.health <= 8) {
        await eatIfNeeded(ctx, true);
        if (ctx.bot.health <= 8) {
          reason = 'health rendah';
          if (ctx.store.memory.home) await retreatHome(ctx).catch(() => {});
          break;
        }
      }
      const hostile = hostileNearby(ctx.bot, 7);
      if (hostile && ctx.bot.health <= 12) {
        reason = `mob hostile dekat (${hostile.name})`;
        if (ctx.store.memory.home) await retreatHome(ctx).catch(() => {});
        break;
      }
      await eatIfNeeded(ctx);

      const target = selectHuntTarget(
        Object.values(ctx.bot.entities || {}),
        ctx.bot.entity.position,
        radius,
        failedIds,
        { botHealth: ctx.bot.health, home: ctx.store.memory.home },
      );
      if (!target) {
        const scanned = scanEntities(Object.values(ctx.bot.entities || {}), ctx.bot.entity.position, { limit: 30 })
          .filter((e) => e.huntable)
          .map((e) => `${e.name}@${e.position.x},${e.position.y},${e.position.z} jarak=${e.distance} tolak=${huntableRejection(ctx.bot.entities[e.id], ctx.bot.entity.position, radius, failedIds, { botHealth: ctx.bot.health, home: ctx.store.memory.home }) || 'tidak'}`);
        ctx.store.event('warning', `Hunt tidak menemukan target valid; hewan terdeteksi: ${scanned.join('; ') || 'tidak ada'}`);
        // Perluasan terbatas sekali: kelilingi titik jangkar (owner/home/awal)
        // pada siang hari, lalu kembali. Mencegah hunt langsung menyerah
        // hanya karena hewan berada di luar radius pandang awal.
        const tod=ctx.bot.time?ctx.bot.time.timeOfDay:0;
        const isNight=tod>=12541&&tod<=23458;
        if(!expanded&&!isNight&&!ctx.shouldStop()){
          expanded=true;
          const ownerName=(ctx.config.owners||[])[0];
          const owner=ownerName&&ctx.bot.players?ctx.bot.players[ownerName]:null;
          const home=ctx.store.memory.home||startPos;
          const anchor=horizontalDistance(startPos,home)>=OPERATION_MIN_DISTANCE_FROM_HOME?startPos:home;
          ctx.store.event('task','Tidak ada hewan dalam radius awal; memperluas pencarian mengelilingi titik jangkar');
          let found=null;
          for(const [dx,dz] of (anchor===startPos?[[40,0],[0,40],[-40,0],[0,-40],[40,40],[-40,-40]]:[[0,320],[320,0],[0,-320],[-320,0],[226,226],[-226,226],[226,-226],[-226,-226]])){
            if(ctx.shouldStop()) break;
            const wp={x:Math.floor(anchor.x)+dx,y:Math.floor(anchor.y),z:Math.floor(anchor.z)+dz};
            try{ await withTimeout(gotoPosition(ctx,wp,2),45000,'Perluasan pencarian hewan'); }catch{ /* waypoint gagal, lanjut */ }
            found=selectHuntTarget(Object.values(ctx.bot.entities||{}),ctx.bot.entity.position,radius,failedIds,{botHealth:ctx.bot.health,home:ctx.store.memory.home});
            if(found) break;
            if(ctx.bot.health<=12&&hostileNearby(ctx.bot,7)) break;
          }
          if(!found&&!ctx.shouldStop()){
            try{ await withTimeout(gotoPosition(ctx,anchor,2),45000,'Kembali ke titik jangkar'); }catch{ /* abaikan */ }
          }
          if(found) continue;
        }
        reason = killed > 0 ? 'hewan habis pada jarak minimal 300 blok dari home' : 'tidak ada hewan buruan pada jarak minimal 300 blok dari home setelah perluasan pencarian';
        break;
      }

      const weapon = await equipBestWeapon(ctx);
      ctx.store.event('task', `Berburu ${target.name} di ${target.position}${weapon ? ` dengan ${weapon}` : ' dengan tangan kosong'}`);
      const deadline = Date.now() + perAnimalTimeoutMs;
      let dead = false;
      let hits = 0;
      let lastSeenAt = Date.now();
      let lastChaseAt = 0;
      while (!ctx.shouldStop() && Date.now() < deadline) {
        const current = ctx.bot.entities[target.id];
        if (!current) {
          // Entity hilang setelah dipukul dari dekat dianggap mati; hilang
          // tanpa pukulan berarti keluar jangkauan, bukan keberhasilan.
          dead = hits > 0 && Date.now() - lastSeenAt < 5000;
          break;
        }
        lastSeenAt = Date.now();
        if (current.health !== undefined && current.health !== null && current.health <= 0) {
          dead = true;
          break;
        }
        const distance = ctx.bot.entity.position.distanceTo(current.position);
        if (distance <= 3.4) {
          try { ctx.bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
          try {
            await ctx.bot.lookAt(current.position.offset(0, (current.height || 1) * 0.6, 0), true);
          } catch { /* abaikan gagal menatap */ }
          ctx.bot.attack(current);
          hits += 1;
          await sleep(650);
        } else {
          // Kejar posisi entity yang terlihat dan perbarui tujuan berkala;
          // GoalFollow dinamis saja tidak andal pada koneksi Bedrock ini.
          if (Date.now() - lastChaseAt > 2000) {
            lastChaseAt = Date.now();
            try {
              ctx.bot.pathfinder.setGoal(new goals.GoalNear(
                Math.floor(current.position.x), Math.floor(current.position.y), Math.floor(current.position.z), 1,
              ), true);
            } catch { /* abaikan */ }
          }
          await sleep(300);
        }
      }
      ctx.bot.pathfinder.setGoal(null);

      if (ctx.shouldStop()) {
        reason = 'dihentikan';
        break;
      }
      if (!dead) {
        failedIds.add(target.id);
        ctx.store.event('warning', `Gagal memburu ${target.name}, lanjut target lain`);
        continue;
      }
      killed += 1;
      ctx.store.addStat('hunted', 1);
      await sleep(400);
      await collectDrops(ctx, 8);
    }
  } finally {
    if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
  }

  if (ctx.shouldStop() && reason === 'selesai') reason = 'dihentikan';
  const meat = meatCount(ctx.bot) - meatBefore;
  ctx.store.event('task', `Berburu selesai: ${killed} hewan, daging +${meat} (${reason})`);
  return { killed, meat, reason };
}


async function useBed(ctx, coords = null) {
  let bed = null;
  if (coords) {
    bed = ctx.bot.blockAt(toVec3(coords));
    if (!isBedBlock(bed)) {
      const near = ctx.bot.findBlocks({ matching: (b) => isBedBlock(b), point: toVec3(coords), maxDistance: 3, count: 8 })
        .map((pos) => ctx.bot.blockAt(pos));
      bed = selectBedBlock(near, ctx.bot.entity.position);
    }
    if (!bed) throw new Error(`Blok kasur tidak ditemukan di dekat ${coords.x} ${coords.y} ${coords.z}.`);
  } else {
    const positions = ctx.bot.findBlocks({ matching: (b) => isBedBlock(b), maxDistance: 16, count: 16 });
    bed = selectBedBlock(positions.map((pos) => ctx.bot.blockAt(pos)), ctx.bot.entity.position);
    if (!bed) throw new Error('Tidak ada kasur dalam radius 16 blok. Beri koordinat: hutao setspawn x y z.');
  }
  await withTimeout(gotoPosition(ctx, bed.position, 2), 60000, 'Jalan ke kasur');
  const fresh = ctx.bot.blockAt(bed.position);
  if (!isBedBlock(fresh)) throw new Error('Kasur hilang sebelum diklik.');
  await ctx.bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true);
  const messages = [];
  const onMessage = (msg) => { if (msg) messages.push(String(msg)); };
  if (ctx.bot.on) ctx.bot.on('messagestr', onMessage);
  const timeOfDay = ctx.bot.time ? ctx.bot.time.timeOfDay : 0;
  const isNight = timeOfDay >= 12541 && timeOfDay <= 23458;
  let slept = false;
  try {
    if (isNight && typeof ctx.bot.sleep === 'function') {
      try { await ctx.bot.sleep(fresh); slept = true; }
      catch { await ctx.bot.activateBlock(fresh); }
    } else {
      // Siang hari bot.sleep() menolak sebelum klik; klik langsung agar spawn point diatur server.
      await ctx.bot.activateBlock(fresh);
    }
    await sleep(1200);
  } finally {
    if (ctx.bot.removeListener) ctx.bot.removeListener('messagestr', onMessage);
  }
  slept = slept || Boolean(ctx.bot.isSleeping);
  const pos = { x: fresh.position.x, y: fresh.position.y, z: fresh.position.z };
  ctx.store.setMemory('spawnBed', pos);
  const relevant = messages.filter((m) => /spawn|tidur|sleep|bed|kasur|malam|night/i.test(m)).slice(-2).join(' ');
  ctx.store.event('task', `Kasur diklik di ${pos.x} ${pos.y} ${pos.z}; tidur=${slept}${relevant ? `; pesan server: ${relevant}` : ''}`);
  return { position: pos, sleeping: slept, isNight, message: relevant || null };
}

function inventoryCountBy(bot, predicate) {
  return bot.inventory.items().filter((i) => predicate(i.name)).reduce((sum, i) => sum + i.count, 0);
}

async function equipByRank(ctx, patterns) {
  const items = ctx.bot.inventory.items();
  for (const pattern of patterns) {
    const item = items.find((i) => pattern.test(i.name));
    if (item) { await ctx.bot.equip(item, 'hand'); return item.name; }
  }
  return null;
}

// Gather dirt hanya di area jauh: target wajib minimal 300 blok dari home
// 9 69 -197, sehingga halaman base tidak pernah digali untuk stok isian
// flatten. Bila bot masih di dalam radius itu, bot berjalan keluar per
// langkah 32 blok sambil memindai ulang; penggalian baru dimulai setelah
// targetnya sendiri memenuhi jarak minimal. Satu blok permukaan per
// kolom, drop dikumpulkan, hasil dan jarak home dilaporkan.
async function gatherDirt(ctx, count = 64) {
  const home = ctx.store.memory.home || DEFAULT_HOME_POSITION;
  const zones = ensureDefaultProtectedZones(ctx.store);
  const before = flattenFillCount(ctx.bot.inventory.items());
  const exclude = new Set();
  let dug = 0; let failures = 0; let consecutiveFailures = 0;
  let travelSteps = 0; let directionOffset = 0;
  const byType = {};
  let reason = 'selesai';
  const gained = () => flattenFillCount(ctx.bot.inventory.items()) - before;
  const homeDistance = () => Math.round(horizontalDistance(ctx.bot.entity.position, home));

  while (gained() < count && !ctx.shouldStop()) {
    if (ctx.bot.health <= 8) { await eatIfNeeded(ctx, true); if (ctx.bot.health <= 8) { reason = 'health rendah'; break; } }
    const hostile = hostileNearby(ctx.bot, 7);
    if (hostile && ctx.bot.health <= 12) { reason = `mob hostile dekat (${hostile.name})`; break; }
    await eatIfNeeded(ctx);
    const items = ctx.bot.inventory.items();
    if (items.length >= 36 && !items.some((i) => i.name === 'dirt' && i.count < 64)) {
      reason = 'inventory penuh; deposit dulu sebelum gather dirt lagi';
      break;
    }
    let positions = [];
    try {
      positions = ctx.bot.findBlocks({
        matching: (b) => isDirtGatherBlock(b), maxDistance: 32, count: 64,
      }) || [];
    } catch { positions = []; }
    const target = selectDirtGatherBlock(
      positions.map((pos) => ctx.bot.blockAt(pos)).filter(Boolean),
      ctx.bot.entity.position, exclude,
      { home, protectedZones: zones },
    );
    if (!target) {
      if (travelSteps >= 24) {
        reason = `tidak ada dirt/grass_block permukaan dalam radius 32 blok pada jarak minimal 300 blok dari home ${home.x} ${home.y} ${home.z} (bot ${homeDistance()} blok dari home)`;
        break;
      }
      // Pilih langkah yang menjauhi home, atau tetap di luar radius 300
      // blok saat mencari area dirt setelah sampai di area jauh.
      const botDistance = horizontalDistance(ctx.bot.entity.position, home);
      let waypoint = null;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = dirtGatherTravelWaypoint(ctx.bot.entity.position, home, {
          directionOffset: directionOffset + attempt,
        });
        const candidateDistance = horizontalDistance(candidate, home);
        const outward = botDistance < OPERATION_MIN_DISTANCE_FROM_HOME
          ? candidateDistance > botDistance
          : candidateDistance >= OPERATION_MIN_DISTANCE_FROM_HOME;
        if (outward) { waypoint = candidate; directionOffset += attempt; break; }
      }
      if (!waypoint) {
        reason = `tidak ada langkah aman menjauhi home ${home.x} ${home.y} ${home.z} (bot ${homeDistance()} blok dari home)`;
        break;
      }
      const start = ctx.bot.entity.position;
      const startDistance = homeDistance();
      travelSteps += 1;
      try {
        await withTimeout(gotoPosition(ctx, waypoint, 2), 30000,
          botDistance < OPERATION_MIN_DISTANCE_FROM_HOME
            ? 'Berjalan keluar radius 300 blok dari home untuk gather dirt'
            : 'Mencari area dirt jauh');
      } catch { /* langkah gagal; arah berikutnya dicoba pada putaran berikut */ }
      const moved = ctx.bot.entity.position.distanceTo(start);
      if (moved < 4) directionOffset += 1;
      else if (startDistance >= OPERATION_MIN_DISTANCE_FROM_HOME) directionOffset += 1;
      continue;
    }
    const key = `${target.position.x},${target.position.y},${target.position.z}`;
    const column = `${target.position.x},${target.position.z}`;
    // Hanya permukaan terbuka: dirt di bawah log, sapling, chest, atau
    // blok bangunan tidak digali agar pohon/bangunan jauh tidak rusak.
    const above = ctx.bot.blockAt(new Vec3(target.position.x, target.position.y + 1, target.position.z));
    if (above && above.name !== 'air' && !SOFT_BLOCK_NAMES.has(above.name)) {
      exclude.add(column);
      continue;
    }
    try {
      await equipByRank(ctx, [/netherite_shovel$/, /diamond_shovel$/, /iron_shovel$/,
        /stone_shovel$/, /golden_shovel$/, /wooden_shovel$/, /_shovel$/]).catch(() => null);
      await withTimeout(gotoPosition(ctx, target.position, 2), 25000, 'Jalan ke dirt jauh');
      const fresh = ctx.bot.blockAt(target.position);
      // Periksa ulang tepat sebelum menggali: nama dan jarak home wajib
      // tetap memenuhi aturan area jauh.
      if (!isDirtGatherBlock(fresh)
        || !isOperationTarget(fresh.position, home)
        || isProtectedPosition(fresh.position, zones)) {
        exclude.add(column);
        continue;
      }
      const feet = toVec3(ctx.bot.entity.position);
      if (feet.x === fresh.position.x && feet.z === fresh.position.z
        && feet.y === fresh.position.y + 1) {
        let steppedOut = false;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const stand = new Vec3(fresh.position.x + dx, feet.y, fresh.position.z + dz);
          if (!isSafeStand(ctx.bot, stand)) continue;
          await withTimeout(gotoPosition(ctx, stand, 0), 10000, 'Turun dari dirt target').catch(() => {});
          const now = toVec3(ctx.bot.entity.position);
          if (!(now.x === fresh.position.x && now.z === fresh.position.z)) { steppedOut = true; break; }
        }
        if (!steppedOut) { exclude.add(column); continue; }
      }
      await ctx.bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true);
      await withTimeout(ctx.bot.dig(fresh), 30000, 'Menggali dirt jauh');
      dug += 1;
      byType[fresh.name] = (byType[fresh.name] || 0) + 1;
      ctx.store.addStat('gatheredDirt', 1);
      exclude.add(column); // satu blok permukaan per kolom
      await sleep(300);
      await collectDrops(ctx, 6).catch(() => 0);
      consecutiveFailures = 0;
    } catch (error) {
      exclude.add(key);
      exclude.add(column);
      failures += 1;
      consecutiveFailures += 1;
      if (failures === 1) ctx.store.event('warning', `Gather dirt gagal di ${key}: ${error.message} (kegagalan berikutnya diringkas)`);
      try { ctx.bot.pathfinder.setGoal(null); } catch { /* abaikan */ }
      if (consecutiveFailures >= 5) {
        reason = `berhenti setelah 5 kegagalan berturut-turut (${failures} target gagal)`;
        break;
      }
    }
  }
  if (ctx.shouldStop() && reason === 'selesai') reason = 'dihentikan';
  const pos = ctx.bot.entity.position;
  const result = {
    type: 'dirt', requested: count, gained: gained(), dug, byType, failures,
    home: { x: home.x, y: home.y, z: home.z },
    homeDistance: homeDistance(),
    position: { x: pos.x, y: pos.y, z: pos.z },
    reason,
  };
  ctx.store.event('task', `Gather dirt selesai: +${result.gained} dirt dari ${dug} blok ${JSON.stringify(byType)} pada ${result.homeDistance} blok dari home ${home.x} ${home.y} ${home.z}, posisi ${pos} (${reason})`);
  return result;
}

async function gatherMaterials(ctx, type, count = 16, woodType = null) {
  if (!['wood', 'stone', 'food', 'dirt'].includes(type)) throw new Error('Format: gather wood|stone|food|dirt [jumlah]');
  if (type === 'dirt') return gatherDirt(ctx, count);
  if (type === 'food') {
    const before = inventoryCountBy(ctx.bot, (n) => FOOD_NAMES.has(n));
    const hunt = await huntAnimals(ctx, Math.max(1, Math.min(20, count)));
    await collectDrops(ctx, 8);
    const gained = inventoryCountBy(ctx.bot, (n) => FOOD_NAMES.has(n)) - before;
    return { type, gained, reason: `berburu ${hunt.killed} hewan (${hunt.reason})` };
  }
  const isWood = type === 'wood';
  await ensureTools(ctx).catch(() => {});
  if (!isWood) {
    const pickaxe = await equipByRank(ctx, [/netherite_pickaxe$/, /diamond_pickaxe$/, /iron_pickaxe$/, /stone_pickaxe$/, /golden_pickaxe$/, /wooden_pickaxe$/, /_pickaxe$/]);
    if (!pickaxe) return { type, gained: 0, reason: 'butuh pickaxe untuk menambang batu; tangan kosong tidak menghasilkan drop' };
  }
  const countPredicate = isWood
    ? (n) => /(_log|_wood|_stem|_hyphae)$/.test(n) && (!woodType || woodTypeOfLog(n) === woodType)
    : (n) => ['cobblestone', 'cobbled_deepslate', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff'].includes(n);
  const before = inventoryCountBy(ctx.bot, countPredicate);
  const exclude = new Set();
  let reason = 'selesai';
  let consecutiveFailures = 0;
  let totalFailures = 0;
  while (inventoryCountBy(ctx.bot, countPredicate) - before < count && !ctx.shouldStop()) {
    if (ctx.bot.health <= 8) { await eatIfNeeded(ctx, true); if (ctx.bot.health <= 8) { reason = 'health rendah'; break; } }
    const hostile = hostileNearby(ctx.bot, 7);
    if (hostile && ctx.bot.health <= 12) { reason = `mob hostile dekat (${hostile.name})`; break; }
    await eatIfNeeded(ctx);
    const positions = ctx.bot.findBlocks({
      matching: (b) => (isWood ? isLogBlock(b) : isStoneBlock(b)),
      maxDistance: 32, count: 32,
    });
    const target = selectGatherBlock(positions.map((pos) => ctx.bot.blockAt(pos)), ctx.bot.entity.position, type, exclude, { woodType, protectedZones: ensureDefaultProtectedZones(ctx.store), home: ctx.store.memory.home });
    if (!target) { reason = isWood ? `tidak ada log${woodType ? ` ${woodType}` : ''} terjangkau dari tanah dalam radius 32 blok pada jarak minimal 300 blok dari home (zona terlindungi dan area dekat base dilewati)` : 'tidak ada batu terbuka terjangkau dalam radius 32 blok'; break; }
    const key = `${target.position.x},${target.position.y},${target.position.z}`;
    try {
      if (isWood) await equipByRank(ctx, [/netherite_axe$/, /diamond_axe$/, /iron_axe$/, /stone_axe$/, /golden_axe$/, /wooden_axe$/, /_axe$/]);
      await withTimeout(gotoPosition(ctx, target.position, 2), 25000, 'Jalan ke target gather');
      const fresh = ctx.bot.blockAt(target.position);
      if (!(isWood ? isLogBlock(fresh) : isStoneBlock(fresh))) { exclude.add(key); continue; }
      await ctx.bot.lookAt(fresh.position.offset(0.5, 0.5, 0.5), true);
      await withTimeout(ctx.bot.dig(fresh), 30000, 'Menggali target gather');
      ctx.store.addStat(isWood ? 'gatheredWood' : 'gatheredStone', 1);
      await sleep(300);
      await collectDrops(ctx, 6);
      // Siklus deposit: jangan bawa hasil terlalu banyak (mati = inventory hilang).
      const depositCheck = shouldDeposit(ctx.bot.inventory.items());
      if (depositCheck.deposit && ctx.store.memory.storage
        && inventoryCountBy(ctx.bot, countPredicate) - before < count) {
        ctx.store.event('task', `Deposit berkala saat gather: ${depositCheck.reason}`);
        await depositInventory(ctx).catch((error) => ctx.store.event('warning', `Deposit berkala gagal: ${error.message}`));
      }
      if (isWood) {
        const felledType = woodTypeOfLog(fresh.name);
        const sapling = ctx.bot.inventory.items().find((i) => i.name === `${felledType}_sapling`)
          || ctx.bot.inventory.items().find((i) => /_sapling$/.test(i.name));
        const below = ctx.bot.blockAt(target.position.offset(0, -1, 0));
        const now = ctx.bot.blockAt(target.position);
        if (sapling && below && ['dirt', 'grass_block', 'podzol', 'coarse_dirt'].includes(below.name)
          && now && now.name === 'air') {
          try {
            await ctx.bot.equip(sapling, 'hand');
            await ctx.bot.placeBlock(below, new Vec3(0, 1, 0));
          } catch { /* tanam ulang bersifat opsional */ }
        }
      }
      consecutiveFailures = 0;
    } catch (error) {
      // Blacklist seluruh kolom (x,z) agar log tinggi lain di pohon yang sama
      // tidak dicoba berulang; kegagalan diringkas, bukan di-spam per target.
      exclude.add(key);
      exclude.add(`${target.position.x},${target.position.z}`);
      consecutiveFailures += 1;
      totalFailures += 1;
      if (totalFailures === 1) ctx.store.event('warning', `Gather ${type} gagal di ${key}: ${error.message} (kegagalan berikutnya diringkas)`);
      if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
      if (consecutiveFailures >= 5) { reason = `berhenti setelah 5 kegagalan pathfinding berturut-turut (${totalFailures} target gagal)`; break; }
    }
  }
  if (ctx.shouldStop() && reason === 'selesai') reason = 'dihentikan';
  const gained = inventoryCountBy(ctx.bot, countPredicate) - before;
  if (totalFailures > 0 && reason === 'selesai') reason = `selesai, ${totalFailures} target gagal dilewati`;
  ctx.store.event('task', `Gather ${type} selesai: +${gained} (${reason})`);
  return { type, gained, reason };
}


// ---- Crafting dasar ----
const TOOL_KINDS=['axe','pickaxe','sword','shovel'];
const CRAFTABLE=new Set(['planks','stick','crafting_table','torch','furnace','chest','glass_pane','bucket','shears','lantern',
  ...TOOL_KINDS.flatMap((k)=>[`wooden_${k}`,`stone_${k}`,`iron_${k}`])]);
function isCraftable(name){
  const n=String(name||'').toLowerCase();
  return CRAFTABLE.has(n)
    || /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|poplar)_(planks|stairs|slab|door|fence|fence_gate|trapdoor)$/.test(n)
    || /^(white|black|gray|light_gray)_bed$/.test(n);
}
// Resep logis untuk perencanaan bahan; eksekusi memakai bot.recipesFor/bot.craft
// agar resep server (termasuk add-on) yang berlaku.
function recipeNeeds(itemName){
  const name=String(itemName||'').toLowerCase();
  if(name==='planks') return {needs:{log:1},result:4,table:false};
  if(name==='stick') return {needs:{planks:2},result:4,table:false};
  if(name==='crafting_table') return {needs:{planks:4},result:1,table:false};
  if(name==='chest') return {needs:{planks:8},result:1,table:true};
  if(name==='furnace') return {needs:{cobblestone:8},result:1,table:true};
  if(name==='torch') return {needs:{coal_or_charcoal:1,stick:1},result:4,table:false};
  if(name==='glass_pane') return {needs:{glass:6},result:16,table:true};
  if(name==='bucket') return {needs:{iron_ingot:3},result:1,table:true};
  if(name==='shears') return {needs:{iron_ingot:2},result:1,table:false};
  if(name==='lantern') return {needs:{iron_nugget:8,torch:1},result:1,table:true};
  const woodPart=name.match(/^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|poplar)_(planks|stairs|slab|door|fence|fence_gate|trapdoor)$/);
  if(woodPart){
    const planks=`${woodPart[1]}_planks`;
    if(woodPart[2]==='planks') return {needs:{[`${woodPart[1]}_log`]:1},result:4,table:false};
    if(woodPart[2]==='stairs') return {needs:{[planks]:6},result:4,table:true};
    if(woodPart[2]==='slab') return {needs:{[planks]:3},result:6,table:true};
    if(woodPart[2]==='door') return {needs:{[planks]:6},result:3,table:true};
    if(woodPart[2]==='fence') return {needs:{[planks]:4,stick:2},result:3,table:true};
    if(woodPart[2]==='fence_gate') return {needs:{[planks]:2,stick:4},result:1,table:true};
    if(woodPart[2]==='trapdoor') return {needs:{[planks]:6},result:2,table:true};
  }
  const bed=name.match(/^(white|black|gray|light_gray)_bed$/);
  if(bed) return {needs:{[`${bed[1]}_wool`]:3,planks:3},result:1,table:true};
  const tool=name.match(/^(wooden|stone|iron)_(axe|pickaxe|sword|shovel)$/);
  if(tool){
    const head=tool[1]==='wooden'?'planks':tool[1]==='iron'?'iron_ingot':'cobblestone';
    const headCount=tool[2]==='sword'?2:tool[2]==='shovel'?1:3;
    const stickCount=tool[2]==='sword'?1:2;
    return {needs:{[head]:headCount,stick:stickCount},result:1,table:true};
  }
  return null;
}
function planCraft(counts,itemName,count=1){
  const name=String(itemName||'').toLowerCase();
  const recipe=recipeNeeds(name);
  if(!recipe) return null;
  const batches=Math.ceil(count/recipe.result);
  const logs=Object.entries(counts||{}).filter(([n])=>/(_log|_wood|_stem|_hyphae)$/.test(n)).reduce((a,[,c])=>a+c,0);
  const available={...counts,log:logs,coal_or_charcoal:(counts.coal||0)+(counts.charcoal||0)};
  const missing={};
  for(const [mat,per] of Object.entries(recipe.needs)){
    const need=per*batches;
    // Planks dan stick dapat dibuat dari log/planks yang ada.
    let have=available[mat]||0;
    if(mat==='planks') have+=(available.log||0)*4;
    const specificPlanks=mat.match(/^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|poplar)_planks$/);
    if(specificPlanks) have+=(available[`${specificPlanks[1]}_log`]||0)*4;
    if(mat==='stick') have+=Math.floor(((available.planks||0)+(available.log||0)*4)/2)*4;
    if(have<need) missing[mat]=need-have;
  }
  return {item:name,count,batches,needs:recipe.needs,table:recipe.table,missing,ok:Object.keys(missing).length===0};
}
function toolDurabilityLeft(item){
  if(!item) return null;
  if(typeof item.maxDurability==='number'&&typeof item.durabilityUsed==='number') return item.maxDurability-item.durabilityUsed;
  if(item.nbt&&typeof item.nbt==='object') return null;
  return null;
}
function missingTools(items){
  const missing=[];
  for(const kind of TOOL_KINDS){
    const owned=(items||[]).filter((i)=>i&&new RegExp(`_${kind}$`).test(i.name));
    if(owned.length===0){ missing.push(kind); continue; }
    const lefts=owned.map(toolDurabilityLeft).filter((v)=>v!==null);
    if(lefts.length===owned.length&&Math.max(...lefts)<=10) missing.push(kind);
  }
  return missing;
}
async function withdrawFromStorage(ctx,names,maxCount=64){
  const storage=ctx.store.memory.storage;
  if(!storage) return 0;
  const block=ctx.bot.blockAt(toVec3(storage));
  if(!block||!isChestBlock(block)) return 0;
  await gotoPosition(ctx,storage,2);
  await ctx.bot.lookAt(block.position.offset(0.5,0.5,0.5),true);
  const chest=await ctx.bot.openChest(block);
  let taken=0;
  try{
    for(const item of chest.containerItems()){
      if(taken>=maxCount) break;
      if(!names.some((n)=>n instanceof RegExp?n.test(item.name):n===item.name)) continue;
      const amount=Math.min(item.count,maxCount-taken);
      try{ await chest.withdraw(item.type,item.metadata,amount,item.nbt); taken+=amount; }catch{ break; }
    }
  }finally{ chest.close(); }
  return taken;
}
async function findOrPlaceCraftingTable(ctx){
  const near=ctx.bot.findBlocks({matching:(b)=>b&&b.name==='crafting_table',maxDistance:16,count:8})
    .map((pos)=>ctx.bot.blockAt(pos)).filter(Boolean);
  if(near.length){
    const table=near.sort((a,b)=>ctx.bot.entity.position.distanceTo(a.position)-ctx.bot.entity.position.distanceTo(b.position))[0];
    await gotoPosition(ctx,table.position,2);
    return {block:ctx.bot.blockAt(table.position),placed:false};
  }
  let item=ctx.bot.inventory.items().find((i)=>i.name==='crafting_table');
  if(!item){
    await craftItem(ctx,'crafting_table',1,{skipTable:true});
    item=ctx.bot.inventory.items().find((i)=>i.name==='crafting_table');
  }
  if(!item) throw new Error('Tidak ada crafting table dan bahan untuk membuatnya tidak cukup.');
  const feet=ctx.bot.entity.position.floored();
  for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1]]){
    const target=feet.offset(dx,0,dz);
    const existing=ctx.bot.blockAt(target);
    const below=ctx.bot.blockAt(target.offset(0,-1,0));
    if(existing&&existing.name==='air'&&isSolid(below)&&!isProtectedPosition(target,ensureDefaultProtectedZones(ctx.store))){
      await ctx.bot.equip(item,'hand');
      await ctx.bot.lookAt(target.offset(0.5,0.5,0.5),true);
      await ctx.bot.placeBlock(below,new Vec3(0,1,0));
      return {block:ctx.bot.blockAt(target),placed:true};
    }
  }
  // Bot bisa terjebak di atas scaffold/dinding: turun ke base dulu.
  await gotoPosition(ctx,{x:14,y:69,z:-191},2).catch(()=>{ if(ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); });
  const feet2=ctx.bot.entity.position.floored();
  for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,-1],[2,0],[0,2]]){
    const target=feet2.offset(dx,0,dz);
    const existing=ctx.bot.blockAt(target);
    const below=ctx.bot.blockAt(target.offset(0,-1,0));
    if(existing&&existing.name==='air'&&isSolid(below)&&!isProtectedPosition(target,ensureDefaultProtectedZones(ctx.store))){
      await ctx.bot.equip(item,'hand');
      await ctx.bot.lookAt(target.offset(0.5,0.5,0.5),true);
      await ctx.bot.placeBlock(below,new Vec3(0,1,0));
      return {block:ctx.bot.blockAt(target),placed:true};
    }
  }
  throw new Error('Tidak ada tempat aman untuk meletakkan crafting table.');
}
async function craftItem(ctx,itemName,count=1,options={}){
  const name=String(itemName||'').toLowerCase();
  if(!isCraftable(name)) throw new Error(`Item belum didukung untuk craft: ${itemName}.`);
  if(typeof ctx.bot.craft!=='function'||typeof ctx.bot.recipesFor!=='function') throw new Error('API crafting tidak tersedia pada koneksi bot ini.');
  const counts=inventoryCounts(inventoryItems(ctx.bot));
  const plan=planCraft(counts,name,count);
  if(plan&&!plan.ok){
    // Ambil bahan dari storage terdekat sebelum menyerah.
    const wanted=[];
    for(const mat of Object.keys(plan.missing)){
      if(mat==='log') wanted.push(/(_log|_wood|_stem|_hyphae)$/);
      else if(mat==='coal_or_charcoal') wanted.push('coal','charcoal');
      else if(mat==='stick') wanted.push('stick',/(_log|_wood|_stem|_hyphae)$/,/_planks$/);
      else wanted.push(mat);
    }
    await withdrawFromStorage(ctx,wanted,128).catch(()=>0);
    const recount=inventoryCounts(inventoryItems(ctx.bot));
    const replan=planCraft(recount,name,count);
    if(replan&&!replan.ok){
      const detail=Object.entries(replan.missing).map(([m,n])=>`${m} x${n}`).join(', ');
      throw new Error(`Bahan craft ${name} belum cukup: kurang ${detail}.`);
    }
  }
  // Sub-craft planks/stick bila kurang.
  const have=(n)=>inventoryCounts(inventoryItems(ctx.bot))[n]||0;
  const logCount=()=>ctx.bot.inventory.items().filter((i)=>/(_log|_wood|_stem|_hyphae)$/.test(i.name)).reduce((a,i)=>a+i.count,0);
  const planksHave=()=>ctx.bot.inventory.items().filter((i)=>/_planks$/.test(i.name)).reduce((a,i)=>a+i.count,0);
  const recipe=recipeNeeds(name);
  const needPlanks=(recipe.needs.planks||0)*plan.batches+(name==='stick'?2*plan.batches:0);
  if(name!=='planks'&&planksHave()<needPlanks&&logCount()>0){
    await craftItem(ctx,'planks',needPlanks-planksHave(),{skipTable:true});
  }
  for(const [mat,per] of Object.entries(recipe.needs)){
    if(/_planks$/.test(mat)&&mat!=='planks'){
      const need=per*plan.batches; const haveSpecific=have(mat);
      const logName=mat.replace(/_planks$/,'_log');
      if(haveSpecific<need&&have(logName)>0) await craftItem(ctx,mat,need-haveSpecific,{skipTable:true});
    }
  }
  const needSticks=(recipe.needs.stick||0)*plan.batches;
  if(name!=='stick'&&have('stick')<needSticks){
    await craftItem(ctx,'stick',needSticks-have('stick'),{skipTable:true});
  }
  let table=null; let placedTable=false;
  if(recipe.table&&!options.skipTable){
    const found=await findOrPlaceCraftingTable(ctx);
    table=found.block; placedTable=found.placed;
  }
  try{
    const registry=ctx.bot.registry;
    const candidates=name==='oak_door'&&!registry.itemsByName[name]?[registry.itemsByName.wooden_door].filter(Boolean):name==='planks'
      ? Object.values(registry.itemsByName).filter((i)=>/_planks$/.test(i.name))
      : [registry.itemsByName[name]].filter(Boolean);
    let crafted=0;
    for(const itemDef of candidates){
      if(crafted>=count) break;
      const recipes=ctx.bot.recipesFor(itemDef.id,null,1,table);
      if(!recipes||recipes.length===0) continue;
      const batches=Math.ceil((count-crafted)/(recipe.result||1));
      await ctx.bot.craft(recipes[0],batches,table);
      crafted+=batches*(recipe.result||1);
    }
    if(crafted===0) throw new Error(`Resep ${name} tidak ditemukan dari server; bahan atau crafting table mungkin belum sesuai.`);
    ctx.store.addStat('crafted',crafted);
    ctx.store.event('task',`Craft ${name} x${crafted} selesai`);
    return {item:name,crafted};
  }finally{
    if(placedTable&&table){
      try{ await ctx.bot.dig(ctx.bot.blockAt(table.position)); await collectDrops(ctx,4); }catch{ /* meja tertinggal tidak fatal */ }
    }
  }
}
async function ensureTools(ctx){
  const missing=missingTools(ctx.bot.inventory.items());
  const made=[]; const failed=[];
  for(const kind of missing){
    if(ctx.shouldStop()) break;
    const cobble=ctx.bot.inventory.items().filter((i)=>['cobblestone','cobbled_deepslate'].includes(i.name)).reduce((a,i)=>a+i.count,0);
    const preferred=cobble>=(kind==='sword'?2:kind==='shovel'?1:3)?`stone_${kind}`:`wooden_${kind}`;
    try{ await craftItem(ctx,preferred,1); made.push(preferred); }
    catch(error){
      try{ await craftItem(ctx,`wooden_${kind}`,1); made.push(`wooden_${kind}`); }
      catch{ failed.push(`${kind}: ${error.message}`); }
    }
  }
  if(made.length) ctx.store.event('task',`Peralatan pengganti dibuat: ${made.join(', ')}`);
  return {made,failed,missing};
}
async function equipArmor(ctx){
  const slots=ctx.bot.inventory&&ctx.bot.inventory.slots?ctx.bot.inventory.slots:[];
  const equipped={};
  for(const [slot,index] of Object.entries(ARMOR_SLOT_INDEX)){
    const item=slots[index];
    equipped[slot]=item?item.name:null;
  }
  const plan=armorToEquip(ctx.bot.inventory.items(),equipped);
  const done=[];
  for(const {slot,name} of plan){
    const item=ctx.bot.inventory.items().find((i)=>i.name===name);
    if(!item) continue;
    try{ await ctx.bot.equip(item,slot); done.push(name); }catch{ /* slot armor mungkin tidak didukung */ }
  }
  if(done.length) ctx.store.event('task',`Armor dipakai: ${done.join(', ')}`);
  return done;
}
// ---- Memasak ----
const FUEL_NAMES=['coal','charcoal','coal_block'];
async function cookMeat(ctx){
  const rawItems=ctx.bot.inventory.items().filter((i)=>RAW_MEAT[i.name]);
  const rawTotal=rawItems.reduce((a,i)=>a+i.count,0);
  if(rawTotal===0) return {cooked:0,reason:'tidak ada daging mentah di inventory'};
  const positions=ctx.bot.findBlocks({matching:(b)=>b&&['furnace','smoker','blast_furnace','campfire','soul_campfire'].includes(b.name),maxDistance:24,count:16});
  const blocks=positions.map((pos)=>ctx.bot.blockAt(pos)).filter(Boolean)
    .sort((a,b)=>ctx.bot.entity.position.distanceTo(a.position)-ctx.bot.entity.position.distanceTo(b.position));
  const furnaceBlock=blocks.find((b)=>['furnace','smoker'].includes(b.name));
  if(!furnaceBlock){
    if(blocks.some((b)=>/campfire$/.test(b.name))){
      return {cooked:0,reason:'hanya ada campfire; memasak di campfire belum didukung andal, letakkan furnace/smoker dekat base'};
    }
    return {cooked:0,reason:'tidak ada furnace/smoker dalam radius 24 blok'};
  }
  if(typeof ctx.bot.openFurnace!=='function') return {cooked:0,reason:'API furnace tidak tersedia pada koneksi bot ini'};
  await gotoPosition(ctx,furnaceBlock.position,2);
  await ctx.bot.lookAt(furnaceBlock.position.offset(0.5,0.5,0.5),true);
  const furnace=await ctx.bot.openFurnace(ctx.bot.blockAt(furnaceBlock.position));
  let cooked=0;
  try{
    const existingOut=furnace.outputItem&&furnace.outputItem();
    if(existingOut){ await furnace.takeOutput(); cooked+=existingOut.count; }
    const fuelItem=ctx.bot.inventory.items().find((i)=>FUEL_NAMES.includes(i.name))
      ||ctx.bot.inventory.items().find((i)=>/(_planks|_log|_wood)$/.test(i.name));
    const hasFuel=(furnace.fuelItem&&furnace.fuelItem())||(furnace.fuel&&furnace.fuel>0);
    if(!hasFuel){
      if(!fuelItem) return {cooked,reason:'tidak ada bahan bakar (coal/charcoal/planks/log) untuk furnace'};
      const fuelAmount=FUEL_NAMES.includes(fuelItem.name)?Math.min(fuelItem.count,Math.ceil(rawTotal/8)):Math.min(fuelItem.count,Math.ceil(rawTotal/1.5));
      await furnace.putFuel(fuelItem.type,fuelItem.metadata,fuelAmount);
    }
    const input=furnace.inputItem&&furnace.inputItem();
    if(!input){
      const raw=rawItems[0];
      await furnace.putInput(raw.type,raw.metadata,raw.count);
    }
    const deadline=Date.now()+Math.min(10*60*1000,(rawTotal+2)*11000);
    while(Date.now()<deadline&&!ctx.shouldStop()){
      await sleep(3000);
      const out=furnace.outputItem&&furnace.outputItem();
      if(out){ await furnace.takeOutput(); cooked+=out.count; }
      const remaining=furnace.inputItem&&furnace.inputItem();
      if(!remaining) break;
      if(ctx.bot.health<=8) break;
    }
  }finally{
    try{ furnace.close(); }catch{ /* abaikan */ }
  }
  ctx.store.addStat('cooked',cooked);
  ctx.store.event('task',`Memasak selesai: ${cooked} item matang`);
  return {cooked,reason:cooked>0?'selesai':'furnace belum menghasilkan output dalam batas waktu'};
}

// ---- Survei dan rumah detail di atas fondasi pengguna ----
function summarizeFoundation(blocks){
  const byY={};
  for(const b of blocks||[]){
    if(!b||!/(_planks|_slab|_stairs)$/.test(b.name)) continue;
    const y=b.position.y;
    if(!byY[y]) byY[y]={y,count:0,minX:Infinity,maxX:-Infinity,minZ:Infinity,maxZ:-Infinity,names:{},cells:new Set()};
    const g=byY[y]; g.count++; g.names[b.name]=(g.names[b.name]||0)+1;
    g.minX=Math.min(g.minX,b.position.x); g.maxX=Math.max(g.maxX,b.position.x);
    g.minZ=Math.min(g.minZ,b.position.z); g.maxZ=Math.max(g.maxZ,b.position.z);
    g.cells.add(`${b.position.x},${b.position.z}`);
  }
  const layers=Object.values(byY).sort((a,b)=>b.count-a.count).map(g=>({
    y:g.y,count:g.count,minX:g.minX,maxX:g.maxX,minZ:g.minZ,maxZ:g.maxZ,
    width:g.maxX-g.minX+1,depth:g.maxZ-g.minZ+1,names:g.names,
    fillRatio:Number((g.count/((g.maxX-g.minX+1)*(g.maxZ-g.minZ+1))).toFixed(3)),
    rows:Object.fromEntries([...g.cells].reduce((m,c)=>{const [x,z]=c.split(',').map(Number); if(!m.has(z))m.set(z,[]); m.get(z).push(x); return m;},new Map()).entries())
  }));
  for(const layer of layers){ for(const z of Object.keys(layer.rows)) layer.rows[z].sort((a,b)=>a-b); }
  return layers;
}
async function surveyHouseSite(ctx){
  await gotoPosition(ctx,{x:-15,y:72,z:-168},3).catch(()=>{});
  const blocks=[];
  for(let y=64;y<=78;y++) for(let x=-42;x<=12;x++) for(let z=-198;z<=-138;z++){
    const b=ctx.bot.blockAt(new Vec3(x,y,z));
    if(b&&/(_planks|_slab|_stairs)$/.test(b.name)) blocks.push(b);
  }
  const layers=summarizeFoundation(blocks);
  const histogram={};
  for(let y=66;y<=74;y++) for(let x=-32;x<=2;x++) for(let z=-188;z<=-148;z++){
    const b=ctx.bot.blockAt(new Vec3(x,y,z)); const n=b?b.name:'null';
    histogram[n]=(histogram[n]||0)+1;
  }
  const below=ctx.bot.blockAt(toVec3(ctx.bot.entity.position).offset(0,-1,0));
  const chestPositions=ctx.bot.findBlocks({matching:(b)=>b&&isChestBlock(b),maxDistance:72,count:64});
  const chests=[];
  const seen=new Set();
  for(const pos of chestPositions){
    const key=`${pos.x},${pos.y},${pos.z}`; if(seen.has(key)) continue; seen.add(key);
    const block=ctx.bot.blockAt(pos);
    const entry={x:pos.x,y:pos.y,z:pos.z,name:block?block.name:'?',items:null,error:null};
    try{
      await gotoPosition(ctx,pos,2);
      await ctx.bot.lookAt(pos.offset(0.5,0.5,0.5),true);
      const chest=await withTimeout(ctx.bot.openChest(ctx.bot.blockAt(pos)),8000,'Buka chest survei');
      try{
        const counts={};
        for(const item of chest.containerItems()) counts[item.name]=(counts[item.name]||0)+item.count;
        entry.items=counts;
      }finally{ chest.close(); }
    }catch(e){ entry.error=e.message; }
    chests.push(entry);
  }
  return {position:{x:ctx.bot.entity.position.x,y:ctx.bot.entity.position.y,z:ctx.bot.entity.position.z},below:below?below.name:null,histogram,layers,chests};
}

// ---- Rumah modern 2 lantai + loft/balkon taman ----
// Persegi terbesar yang seluruhnya di atas fondasi slab pengguna:
// fondasi y70 x -39..-15, z -184..-164; inti penuh x -34..-22, z -183..-167.
const HOUSE = { x0:-34, x1:-22, z0:-183, z1:-167, floorY:70 };
function modernHousePlan(){
  const {x0,x1,z0,z1,floorY}=HOUSE; const blocks=[]; const seen=new Map();
  const add=(x,y,z,name,phase)=>{ const k=`${x},${y},${z}`; seen.set(k,{x,y,z,name,phase}); };
  const perimeter=(fn)=>{ for(let x=x0;x<=x1;x++){fn(x,z0);fn(x,z1);} for(let z=z0+1;z<z1;z++){fn(x0,z);fn(x1,z);} };
  const pillarX=new Set([x0,x0+4,x0+7,x0+11,x1]); const pillarZ=new Set([z0,z0+4,z0+8,z1]);
  const isPillar=(x,z)=>( (z===z0||z===z1)&&pillarX.has(x))||((x===x0||x===x1)&&pillarZ.has(z));
  const doorX=-28;
  for(const [base,phase] of [[71,'floor1'],[76,'floor2']]){
    perimeter((x,z)=>{
      add(x,base,z,isPillar(x,z)?'oak_log':'spruce_planks',phase);
      add(x,base+1,z,isPillar(x,z)?'oak_log':'glass_pane',phase);
      add(x,base+2,z,isPillar(x,z)?'oak_log':'glass_pane',phase);
      add(x,base+3,z,isPillar(x,z)?'oak_log':'spruce_planks',phase);
    });
    // Pintu selatan tengah.
    seen.delete(`${doorX},${base},${z1}`); seen.delete(`${doorX},${base+1},${z1}`);
    add(doorX,base,z1,'oak_door',phase);
    // Aksen vertikal oak di samping pintu.
    for(let y=base;y<=base+3;y++){ add(doorX-1,y,z1,'oak_log',phase); add(doorX+1,y,z1,'oak_log',phase); }
  }
  // Lantai 2 dan atap/balkon slab oak, lubang tangga timur.
  for(let x=x0;x<=x1;x++) for(let z=z0;z<=z1;z++){
    if(!(x===x1&&z>=-172&&z<=-168)) add(x,75,z,'oak_slab','floor2');
    if(!(x===x1&&z>=-177&&z<=-173)) add(x,80,z,'oak_slab','loft');
  }
  // Balkon lantai 2 selatan: slab menjorok + pagar.
  for(let x=x0+2;x<=x1-2;x++){ add(x,75,z1+1,'oak_slab','floor2'); add(x,75,z1+2,'oak_slab','floor2');
    add(x,76,z1+2,'spruce_fence','floor2'); }
  for(let z=z1;z<=z1+2;z++){ add(x0+2,76,z,'spruce_fence','floor2'); add(x1-2,76,z,'spruce_fence','floor2'); }
  // Tangga interior timur dua flight.
  const flight1=[[-168,71],[-169,72],[-170,73],[-171,74]];
  const flight2=[[-173,76],[-174,77],[-175,78],[-176,79]];
  for(const [z,y] of flight1) add(x1,y,z,'oak_stairs','floor1');
  for(const [z,y] of flight2) add(x1,y,z,'oak_stairs','floor2');
  // Loft utara lantai 3, balkon taman selatan terbuka.
  const lz1=-178;
  for(let x=x0;x<=x1;x++){ for(let y=81;y<=83;y++){
    add(x,y,z0,isPillar(x,z0)?'oak_log':(y===82?'glass_pane':'spruce_planks'),'loft');
    add(x,y,lz1,(x===doorX&&y<83)?'air':(isPillar(x,lz1)||x===doorX-1||x===doorX+1?'oak_log':(y===82?'glass_pane':'spruce_planks')),'loft');
  }}
  for(let z=z0+1;z<lz1;z++){ for(let y=81;y<=83;y++){
    add(x0,y,z,pillarZ.has(z)?'oak_log':(y===82?'glass_pane':'spruce_planks'),'loft');
    add(x1,y,z,pillarZ.has(z)?'oak_log':(y===82?'glass_pane':'spruce_planks'),'loft');
  }}
  seen.delete(`${doorX},81,${lz1}`); seen.delete(`${doorX},82,${lz1}`);
  add(doorX,81,lz1,'oak_door','loft');
  for(let x=x0-1;x<=x1+1;x++) for(let z=z0-1;z<=lz1+1;z++) add(x,84,z,'spruce_slab','loft');
  // Pagar balkon taman. Tanaman/pohon tidak ditanam di balkon atau di
  // dalam rumah; sakura hanya di taman halaman luar fondasi (fase garden).
  for(let x=x0;x<=x1;x++) add(x,81,z1,'spruce_fence','loft');
  for(let z=lz1+1;z<z1;z++){ add(x0,81,z,'spruce_fence','loft'); add(x1,81,z,'spruce_fence','loft'); }
  // Interior dasar dan lampu.
  add(x0+1,71,z0+1,'crafting_table','floor1'); add(x0+2,71,z0+1,'furnace','floor1');
  add(x0+3,71,z0+1,'chest','floor1'); add(x0+1,76,z0+1,'white_bed','floor2');
  add(x0+2,76,z0+1,'chest','floor2'); add(doorX,81,z0+1,'crafting_table','loft');
  for(const [x,y,z,phase] of [[x0+1,71,z0+2,'floor1'],[x1-1,71,z1-1,'floor1'],[x0+1,76,z0+2,'floor2'],[x1-1,76,z1-1,'floor2'],[x0+1,81,lz1+1,'loft'],[x1-1,81,z1-1,'loft']])
    add(x,y,z,'torch',phase);

  // Teras memanfaatkan sisa fondasi: pergola timur, taman barat, depan selatan.
  for(const [x,z] of [[-19,-178],[-16,-178],[-19,-172],[-16,-172]])
    for(let y=71;y<=74;y++) add(x,y,z,'oak_log','terrace');
  for(let x=-19;x<=-16;x++){add(x,75,-178,'spruce_slab','terrace');add(x,75,-172,'spruce_slab','terrace');}
  for(let z=-178;z<=-172;z++){add(-19,75,z,'spruce_slab','terrace');add(-16,75,z,'spruce_slab','terrace');add(-16,71,z,'spruce_fence','terrace');}
  // Teras tanpa planter pohon: sakura dipindah ke taman halaman luar.
  for(const [x,z] of [[-18,-177],[-17,-173],[-38,-177],[-37,-173],[-33,-166],[-23,-166]])
    add(x,71,z,'oak_stairs','terrace');
  for(let z=-177;z<=-173;z++) add(-39,71,z,'spruce_fence','terrace');
  for(let x=-33;x<=-23;x++) if(x!==-28) add(x,71,-165,'spruce_fence','terrace');
  for(const [x,z] of [[-30,-166],[-26,-166],[-18,-175],[-36,-175]])
    add(x,71,z,'oak_stairs','terrace');
  for(const [x,y,z] of [[-16,72,-175],[-39,72,-175],[-28,72,-165],[-19,72,-177]])
    add(x,y,z,'torch','terrace');
  // Sakura taman halaman di luar fondasi pengguna (fondasi x -39..-15,
  // z -184..-164): sisi timur dan selatan rumah, jauh dari chest/shelter/lebah.
  for(const [x,z] of [[-12,-166],[-12,-174],[-12,-182],[-20,-160]])
    add(x,71,z,'cherry_sapling','garden');
  for(const b of seen.values()) if(b.name!=='air') blocks.push(b);
  blocks.sort((a,b)=>a.y-b.y||a.z-b.z||a.x-b.x);
  return blocks;
}
function houseMaterialCounts(blocks){
  const counts={}; for(const b of blocks||[]) counts[b.name]=(counts[b.name]||0)+1; return counts;
}
async function withdrawFromChestAt(ctx,pos,names,maxCount=256){
  const block=ctx.bot.blockAt(toVec3(pos));
  if(!block||!isChestBlock(block)) return 0;
  await gotoPosition(ctx,pos,2);
  await ctx.bot.lookAt(block.position.offset(0.5,0.5,0.5),true);
  const chest=await withTimeout(ctx.bot.openChest(ctx.bot.blockAt(toVec3(pos))),8000,'Buka chest bahan');
  let taken=0;
  try{
    for(const item of chest.containerItems()){
      if(taken>=maxCount) break;
      if(!names.some((n)=>n instanceof RegExp?n.test(item.name):n===item.name)) continue;
      const amount=Math.min(item.count,maxCount-taken);
      try{ await chest.withdraw(item.type,item.metadata,amount,item.nbt); taken+=amount; }catch{ break; }
    }
  }finally{ chest.close(); }
  return taken;
}
const HOUSE_CHESTS=[{x:14,y:69,z:-193},{x:6,y:70,z:-207}];
async function prepareHouseMaterials(ctx,blocks){
  const need=houseMaterialCounts(blocks);
  const plan=buildPlanner.planMaterials(blocks,inventoryCounts(inventoryItems(ctx.bot)));
  ctx.store.event('task',`Rencana material rumah: ${plan.totalBlocks} blok, kurang ${plan.missingTotal} (${plan.rows.filter(r=>r.missing>0).map(r=>`${r.name} ${r.missing}`).join(', ')||'lengkap'})`);
  const have=()=>inventoryCounts(inventoryItems(ctx.bot));
  // Ambil bahan mentah dan jadi dari chest yang ada.
  const wanted=['oak_log','spruce_log','oak_planks','spruce_planks','oak_slab','spruce_slab','oak_stairs','spruce_fence','oak_door','glass','glass_pane','dirt','cherry_sapling','white_wool','coal','charcoal','cobblestone','stick','torch','chest','furnace','crafting_table','white_bed','sand'];
  for(const pos of HOUSE_CHESTS){
    // Jangan penuhi inventory; ambil secukupnya per putaran.
    if(ctx.bot.inventory.items().length>=34) break;
    await withdrawFromChestAt(ctx,pos,wanted,512).catch(()=>0);
  }
  const craftIf=(item,count)=>count>0?craftItem(ctx,item,count).catch((e)=>{ctx.store.event('warning',`Craft ${item} gagal: ${e.message}`);return null;}):null;
  // Craft turunan dari log yang terbawa.
  for(const [item,per] of [['oak_slab',1],['spruce_slab',1],['oak_stairs',1],['spruce_fence',1],['oak_door',1],['glass_pane',1],['torch',1],['white_bed',1],['chest',1],['furnace',1]]){
    const missing=(need[item]||0)-(have()[item]||0);
    if(missing>0) await craftIf(item,missing);
  }
  for(const item of ['oak_planks','spruce_planks']){
    const missing=(need[item]||0)-(have()[item]||0);
    if(missing>0) await craftIf(item,missing);
  }
  return {need,have:have()};
}
async function placeHouseBlock(ctx,target,options={}){
  const check=viewAudit.verifyBlueprintPlacement(modernHousePlan(),target);
  if(!check.ok){ ctx.store.event('warning',`Pasang rumah ditolak: ${check.reason}`); return 'rejected'; }
  const pos=new Vec3(target.x,target.y,target.z);
  const existing=ctx.bot.blockAt(pos);
  if(existing&&existing.name===target.name){
    const orientation=buildPlanner.expectedOrientation(target,HOUSE);
    if(buildPlanner.verifyPlacedBlock({...target,...(orientation||{})},existing).ok) return 'already';
  }
  // Stand aman: lantai di bawah plafon, lalu kandidat build-planner.
  // Bot tidak berdiri menyentuh sel target (placeCell menegakkannya).
  const stands=[]; const seenStand=new Set();
  const addStand=(stand)=>{const k=`${stand.x},${stand.y},${stand.z}`; if(seenStand.has(k))return; seenStand.add(k); if(isSafeStand(ctx.bot,stand))stands.push(stand);};
  for(const dy of [-4,-3,-5]) for(let dx=-2;dx<=2;dx++) for(let dz=-2;dz<=2;dz++) addStand(pos.offset(dx,dy,dz));
  for(const cand of buildPlanner.standCandidates(target)) addStand(new Vec3(cand.x,cand.y,cand.z));
  stands.sort((a,b)=>ctx.bot.entity.position.distanceTo(a)-ctx.bot.entity.position.distanceTo(b));
  const orientation=buildPlanner.expectedOrientation(target,HOUSE);
  const result=await cellActions.placeCell(ctx,{x:target.x,y:target.y,z:target.z,name:target.name},{
    item: target.name,
    stands: stands.slice(0,options.fast?4:8),
    gotoStand: async (stand)=>{ await withTimeout(gotoPosition(ctx,stand,1),options.fast?6000:20000,'Jalan ke titik pasang'); },
    // Penghalang lunak/daun boleh digali; blok lain dilaporkan occupied.
    digFirst: Boolean(existing && existing.name!=='air' && (SOFT_BLOCK_NAMES.has(existing.name)||isLeavesBlock(existing))),
    isProtected: (p2)=>isProtectedPosition(p2,ensureDefaultProtectedZones(ctx.store)),
    checkProperties: (block)=>buildPlanner.verifyPlacedBlock({...target,...(orientation||{})},block),
  });
  if(result.status==='no-item') return 'missing';
  if(!result.ok) ctx.store.event('warning',`Pasang ${target.name}@${target.x},${target.y},${target.z}: ${result.status} (${result.reason||'-'})`);
  return result.status;
}
async function buildModernHouse(ctx,phase='all'){
  const all=modernHousePlan();
  // Compiler + validator jalan sebelum bot bergerak: blueprint meleset
  // fondasi, blok tanpa penopang, sakura di dalam footprint, atau plafon
  // bolong tanpa lubang terencana ditolak di sini.
  const compiled=compileHouseBlueprint(all);
  const ordered=compiled.placements.map((pl)=>({x:pl.x,y:pl.y,z:pl.z,name:pl.name,phase:pl.phase}));
  const blocks=phase==='all'?ordered:ordered.filter((b)=>b.phase===phase);
  if(!blocks.length) throw new Error(`Fase rumah tidak dikenal: ${phase}. Pakai floor1|floor2|loft|terrace|garden|all`);
  // Blueprint voxel terukur disimpan sebelum memasang apa pun; audit dan
  // verifikasi penempatan selalu membandingkan ke daftar ini.
  ctx.store.setMemory('houseBlueprint',{
    foundation:viewAudit.FOUNDATION_BOUNDS, house:viewAudit.HOUSE_BOUNDS,
    bounds:viewAudit.blueprintBounds(all), total:all.length, blocks:all,
  });
  if(ctx.setBuildMovements) ctx.setBuildMovements(compiled.bounds);
  await prepareHouseMaterials(ctx,blocks);
  const report={phase,total:blocks.length,placed:0,already:0,occupied:0,missing:0,unreachable:0,noReference:0,failed:0,rejected:0,unverified:0,missingBy:{},failedSamples:[]};
  const restocked=new Set();
  for(const target of blocks){
    if(ctx.shouldStop()) break;
    if(isProtectedPosition(target,ensureDefaultProtectedZones(ctx.store))){ report.occupied++; continue; }
    try{
      let result=await placeHouseBlock(ctx,target);
      if(result==='missing'&&!restocked.has(target.name)){
        restocked.add(target.name);
        await prepareHouseMaterials(ctx,blocks.filter((b)=>b.name===target.name));
        result=await placeHouseBlock(ctx,target);
      }
      if(result==='placed'){report.placed++;ctx.store.addStat('built',1);}
      else if(result==='already')report.already++;
      else if(result==='occupied')report.occupied++;
      else if(result==='missing'){report.missing++;report.missingBy[target.name]=(report.missingBy[target.name]||0)+1;}
      else if(result==='unreachable')report.unreachable++;
      else if(result==='no-reference')report.noReference++;
      else if(result==='rejected'||result==='stopped')report.rejected++;
      else if(result==='unverified')report.unverified++;
      else if(result==='entity-blocked')report.unreachable++;
    }catch(e){
      report.failed++;
      if(report.failedSamples.length<8)report.failedSamples.push(`${target.name}@${target.x},${target.y},${target.z}: ${e.message}`);
      if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null);
    }
    await sleep(90);
  }
  // Scaffold sementara wajib dibongkar setelah tahap selesai, tidak boleh
  // tertinggal sebagai jembatan/tower permanen.
  // Audit + repair terbatas terhadap checks compiler (fase ini saja bila
  // phase bukan all, agar layer berikutnya belum dituntut selesai).
  const phaseCompiled = phase==='all' ? compiled : {
    ...compiled,
    placements: compiled.placements.filter((pl)=>pl.phase===phase),
    checks: compiled.checks.filter((c)=>c.phase===phase),
    air: phase==='garden' ? [] : compiled.air,
  };
  const repair=await repairCompiled(ctx,phaseCompiled,(c,t)=>placeHouseBlock(c,t,{fast:true}));
  report.repairRounds=repair.rounds;
  report.verified=repair.audit.present.length;
  report.checks=phaseCompiled.checks.length;
  report.mismatches=repair.audit.missing.length+repair.audit.wrong.length+repair.audit.airFilled.length;
  report.scaffoldCleanup=await cleanupScaffoldLedger(ctx).catch((e)=>({removed:0,failed:0,remaining:scaffoldLedger(ctx.store).length,error:e.message}));
  if(ctx.restoreMovements) ctx.restoreMovements();
  ctx.store.event('task',`Build rumah modern ${phase}: ${JSON.stringify(report)}`);
  return report;
}
async function teardownModernHouse(ctx){
  const F={x0:-39,x1:-15,z0:-184,z1:-164,y0:71,y1:96};
  const skipName=(n)=>!n||['air','cave_air','void_air','water','lava','bedrock','chest','trapped_chest','barrel','campfire','soul_campfire'].includes(n)||/_bed$/.test(n);
  const scan=()=>{
    const targets=[];
    for(let y=F.y1;y>=F.y0;y--)for(let x=F.x0;x<=F.x1;x++)for(let z=F.z0;z<=F.z1;z++){
      const b=ctx.bot.blockAt(new Vec3(x,y,z));
      if(b&&!skipName(b.name)&&!isAuditDigProtected(ctx,new Vec3(x,y,z),b.name)) targets.push({x,y,z,name:b.name});
    }
    return targets;
  };
  const scanScaffold=async()=>{
    const report=await scanHouseArea(ctx,{travel:false}).catch(()=>null);
    return report?report.floatingScaffold.filter((b)=>b.y>=71&&!skipName(b.name)):[];
  };
  const depositSorted=async()=>{
    let items=0,food=0;
    try{ ctx.store.setMemory('storage',{x:14,y:69,z:-193}); items=await depositInventory(ctx,'items'); }catch(e){ ctx.store.event('warning',`Deposit items demolish gagal: ${e.message}`); }
    try{ ctx.store.setMemory('storage',{x:14,y:70,z:-193}); food=await depositInventory(ctx,'food'); }catch(e){ ctx.store.event('warning',`Deposit food demolish gagal: ${e.message}`); }
    ctx.store.setMemory('storage',{x:14,y:69,z:-193});
    return {items,food};
  };
  if(!ctx.bot.inventory.items().some((i)=>/_axe$/.test(i.name))){
    for(const pos of HOUSE_CHESTS){
      await withdrawFromChestAt(ctx,pos,['stone_axe','stone_pickaxe','stone_shovel','iron_axe','iron_pickaxe','wooden_axe','cobblestone','stick'],64).catch(()=>0);
      if(ctx.bot.inventory.items().some((i)=>/_axe$/.test(i.name))) break;
    }
    if(!ctx.bot.inventory.items().some((i)=>/_axe$/.test(i.name))) await ensureTools(ctx).catch(()=>null);
  }
  let removed=0,failed=0,cycles=0; const byType={}; let deposited={items:0,food:0};
  const initial=scan().length;
  const maybeDeposit=async()=>{
    if(ctx.bot.inventory.items().length>=24){
      await collectDrops(ctx,6).catch(()=>0);
      const d=await depositSorted(); deposited.items+=d.items; deposited.food+=d.food;
      if(!ctx.bot.inventory.items().some((i)=>/_axe$/.test(i.name))) await ensureTools(ctx).catch(()=>null);
    }
  };
  // Sapu dari titik berdiri: gali semua blok terjangkau dari posisi bot
  // tanpa pathfinding per blok. Titik di fondasi, lantai dalam, keliling.
  const stands=[];
  for(const y of [81,76,71]) for(let x=-36;x<=-18;x+=3) for(let z=-181;z<=-167;z+=3) stands.push({x,y,z});
  for(let x=-38;x<=-16;x+=4){ stands.push({x,y:71,z:-187}); stands.push({x,y:71,z:-161}); }
  for(let z=-182;z<=-166;z+=4){ stands.push({x:-42,y:71,z}); stands.push({x:-12,y:71,z}); }
  const digReachable=async()=>{
    let progressed=0;
    const scaffoldCache=await scanScaffold().catch(()=>[]);
    const blacklist=new Set();
    for(let guard=0;guard<400&&!ctx.shouldStop();guard++){
      const eye=ctx.bot.entity.position.offset(0,1.62,0);
      const feet=toVec3(ctx.bot.entity.position);
      const targets=scan().concat(scaffoldCache.filter((t)=>{const b=ctx.bot.blockAt(new Vec3(t.x,t.y,t.z));return b&&!skipName(b.name);}))
        .filter((t)=>!(feet.x===t.x&&feet.z===t.z&&feet.y===t.y+1))
        .filter((t)=>!blacklist.has(`${t.x},${t.y},${t.z}`))
        .filter((t)=>eye.distanceTo(new Vec3(t.x+0.5,t.y+0.5,t.z+0.5))<=5.4)
        .sort((a,b)=>b.y-a.y||eye.distanceTo(new Vec3(a.x,a.y,a.z))-eye.distanceTo(new Vec3(b.x,b.y,b.z)));
      if(!targets.length) break;
      const t=targets[0]; const pos=new Vec3(t.x,t.y,t.z);
      const block=ctx.bot.blockAt(pos);
      if(!block||skipName(block.name)) continue;
      try{
        if(await digVerified(ctx,pos,10000)){removed++;progressed++;byType[block.name]=(byType[block.name]||0)+1;}
        else {failed++; blacklist.add(`${t.x},${t.y},${t.z}`);}
      }catch{failed++; blacklist.add(`${t.x},${t.y},${t.z}`); if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null);}
      await maybeDeposit();
    }
    return progressed;
  };
  for(let cycle=0;cycle<30&&!ctx.shouldStop();cycle++){
    cycles=cycle+1;
    const before=scan().length+(await scanScaffold()).length;
    ctx.store.event('task',`Demolish siklus ${cycles}: sisa ${before} blok, terbongkar ${removed}`);
    if(!before) break;
    let cycleProgress=await digReachable();
    for(const stand of stands){
      if(ctx.shouldStop()) break;
      if(!scan().length) break;
      const pos=new Vec3(stand.x,stand.y,stand.z);
      try{ await withTimeout(gotoPosition(ctx,stand,2),15000,'Jalan titik sapu demolish'); }
      catch{ if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null); continue; }
      cycleProgress+=await digReachable();
      await collectDrops(ctx,5).catch(()=>0);
    }
    await collectDrops(ctx,8).catch(()=>0);
    await maybeDeposit();
    if(!cycleProgress) break;
  }
  await collectDrops(ctx,8).catch(()=>0);
  const d=await depositSorted(); deposited.items+=d.items; deposited.food+=d.food;
  let remaining=scan();
  for(const p of [{x:-28,y:71,z:-160},{x:-28,y:71,z:-188},{x:-11,y:71,z:-175},{x:-43,y:71,z:-175}]){
    await gotoPosition(ctx,p,2).catch(()=>{if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null);});
    const now=scan(); if(now.length>remaining.length) remaining=now;
  }
  const scaffoldLeft=await scanScaffold();
  const pos=ctx.bot.entity.position;
  const result={initial,removed,failed,cycles,byType,deposited,remaining:remaining.length,remainingSample:remaining.slice(0,20),scaffoldRemaining:scaffoldLeft.length,position:{x:pos.x,y:pos.y,z:pos.z}};
  ctx.store.event('task',`Demolish selesai: terbongkar ${removed}, sisa di atas fondasi ${remaining.length}, scaffold sisa ${scaffoldLeft.length}, deposit ${JSON.stringify(deposited)}`);
  return result;
}
async function gatherSand(ctx,count=80){
  const home=ctx.store.memory.home||DEFAULT_HOME_POSITION;
  const before=inventoryCountBy(ctx.bot,(i)=>['sand','red_sand'].includes(i.name));
  const exclude=new Set(); let dug=0,failures=0,travel=0,offset=0; let reason='selesai';
  while(inventoryCountBy(ctx.bot,(i)=>['sand','red_sand'].includes(i.name))-before<count&&!ctx.shouldStop()){
    if(ctx.bot.health<=8){await eatIfNeeded(ctx,true); if(ctx.bot.health<=8){reason='health rendah';break;}}
    await eatIfNeeded(ctx);
    const positions=ctx.bot.findBlocks({matching:(b)=>b&&['sand','red_sand'].includes(b.name),maxDistance:40,count:128})||[];
    const candidates=positions.map((pos)=>ctx.bot.blockAt(pos)).filter((b)=>b&&isOperationTarget(b.position,home)
      &&!isProtectedPosition(b.position,ensureDefaultProtectedZones(ctx.store))
      &&!exclude.has(`${b.position.x},${b.position.z}`)
      &&Math.abs(b.position.y-Math.floor(ctx.bot.entity.position.y))<=3
      &&ctx.bot.blockAt(b.position.offset(0,1,0)).name==='air')
      .sort((a,b)=>ctx.bot.entity.position.distanceTo(a.position)-ctx.bot.entity.position.distanceTo(b.position));
    const target=candidates[0];
    if(!target){
      if(travel>=40){reason='pasir tidak ditemukan setelah perjalanan jauh';break;}
      const wp=dirtGatherTravelWaypoint(ctx.bot.entity.position,home,{directionOffset:offset});
      travel++;
      try{await withTimeout(gotoPosition(ctx,wp,2),30000,'Jalan cari pasir');}
      catch{offset++; if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null);}
      continue;
    }
    try{
      await gotoPosition(ctx,target.position,2);
      await equipBestTool(ctx,target).catch(()=>{});
      await ctx.bot.lookAt(target.position.offset(0.5,0.5,0.5),true);
      await withTimeout(ctx.bot.dig(ctx.bot.blockAt(target.position)),8000,'Gali pasir');
      dug++; failures=0; await collectDrops(ctx,4).catch(()=>{});
    }catch(e){
      exclude.add(`${target.position.x},${target.position.z}`); failures++;
      if(ctx.bot.pathfinder)ctx.bot.pathfinder.setGoal(null);
      if(failures>=8){reason=`gagal menggali pasir berulang: ${e.message}`;break;}
    }
  }
  const gained=inventoryCountBy(ctx.bot,(i)=>['sand','red_sand'].includes(i.name))-before;
  return {gained,dug,reason,position:{x:ctx.bot.entity.position.x,y:ctx.bot.entity.position.y,z:ctx.bot.entity.position.z}};
}
async function smeltItem(ctx,inputName,count=64){
  const input=ctx.bot.inventory.items().find((i)=>i.name===inputName);
  if(!input) throw new Error(`Tidak ada ${inputName} di inventory untuk dilebur.`);
  let furnaceBlock=null;
  const positions=ctx.bot.findBlocks({matching:(b)=>b&&b.name==='furnace',maxDistance:32,count:8});
  if(positions.length) furnaceBlock=ctx.bot.blockAt(positions[0]);
  if(!furnaceBlock){
    if(!ctx.bot.inventory.items().some((i)=>i.name==='furnace')) await craftItem(ctx,'furnace',1);
    const feet=ctx.bot.entity.position.floored();
    for(const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]){
      const target=feet.offset(dx,0,dz); const below=ctx.bot.blockAt(target.offset(0,-1,0));
      if(ctx.bot.blockAt(target).name==='air'&&isSolid(below)){
        const item=ctx.bot.inventory.items().find((i)=>i.name==='furnace');
        await ctx.bot.equip(item,'hand'); await ctx.bot.lookAt(target.offset(0.5,0.5,0.5),true);
        await ctx.bot.placeBlock(below,new Vec3(0,1,0)); furnaceBlock=ctx.bot.blockAt(target); break;
      }
    }
  }
  if(!furnaceBlock) throw new Error('Tidak ada tempat furnace.');
  await gotoPosition(ctx,furnaceBlock.position,2);
  await ctx.bot.lookAt(furnaceBlock.position.offset(0.5,0.5,0.5),true);
  const furnace=await ctx.bot.openFurnace(ctx.bot.blockAt(furnaceBlock.position));
  let produced=0;
  try{
    const out0=furnace.outputItem&&furnace.outputItem(); if(out0){await furnace.takeOutput();produced+=out0.count;}
    const fuel=ctx.bot.inventory.items().find((i)=>['coal','charcoal'].includes(i.name))
      ||ctx.bot.inventory.items().find((i)=>/(_log|_planks)$/.test(i.name));
    if(fuel&&!(furnace.fuelItem&&furnace.fuelItem())){
      const amount=['coal','charcoal'].includes(fuel.name)?Math.min(fuel.count,Math.ceil(count/8)):Math.min(fuel.count,Math.ceil(count/1.5));
      await furnace.putFuel(fuel.type,fuel.metadata,amount);
    }
    const fresh=ctx.bot.inventory.items().find((i)=>i.name===inputName);
    await furnace.putInput(fresh.type,fresh.metadata,Math.min(fresh.count,count));
    const deadline=Date.now()+(count+4)*11000;
    while(Date.now()<deadline&&produced<count&&!ctx.shouldStop()){
      await sleep(3000);
      const out=furnace.outputItem&&furnace.outputItem();
      if(out){await furnace.takeOutput();produced+=out.count;}
      if(!(furnace.inputItem&&furnace.inputItem())) break;
    }
  }finally{try{furnace.close();}catch{}}
  return {input:inputName,produced};
}

// ---- View/audit rumah dan pembersihan scaffold ----
// Bot tidak punya layar, jadi "view" adalah peta voxel dari state blok:
// top-down per layer Y dan tampilan samping, dibandingkan ke blueprint.
const AUDIT_VIEWPOINTS = [
  { x: -28, y: 71, z: -156 }, { x: -28, y: 71, z: -192 },
  { x: -48, y: 71, z: -175 }, { x: -6, y: 71, z: -175 },
  { x: 20, y: 69, z: -175 }, { x: -64, y: 69, z: -175 },
];
function collectHouseCells(ctx, blueprint = modernHousePlan()) {
  const bounds = viewAudit.AUDIT_SCAN_BOUNDS;
  const cells = new Map();
  for (let y = bounds.y0; y <= bounds.y1; y += 1) {
    for (let x = bounds.x0; x <= bounds.x1; x += 1) {
      for (let z = bounds.z0; z <= bounds.z1; z += 1) {
        const block = ctx.bot.blockAt(new Vec3(x, y, z));
        if (block && block.name && block.name !== 'air') {
          cells.set(`${x},${y},${z}`, { x, y, z, name: block.name });
        }
      }
    }
  }
  // Sel blueprint dicatat juga saat air agar bolong terdeteksi; sel yang
  // chunk-nya belum termuat (blockAt null) dibiarkan unknown.
  for (const expected of blueprint) {
    const block = ctx.bot.blockAt(new Vec3(expected.x, expected.y, expected.z));
    if (block) cells.set(`${expected.x},${expected.y},${expected.z}`,
      { x: expected.x, y: expected.y, z: expected.z, name: block.name || 'air' });
  }
  // Sel air di area peta dicatat agar view tidak menampilkan unknown untuk
  // ruang kosong yang sebenarnya sudah terpindai.
  for (let y = 70; y <= 85; y += 1) for (let x = -40; x <= -14; x += 1) for (let z = -185; z <= -163; z += 1) {
    const block = ctx.bot.blockAt(new Vec3(x, y, z));
    if (block) cells.set(`${x},${y},${z}`, { x, y, z, name: block.name || 'air' });
  }
  return [...cells.values()];
}
async function scanHouseArea(ctx, options = {}) {
  const blueprint = modernHousePlan();
  ctx.store.setMemory('houseBlueprint', {
    foundation: viewAudit.FOUNDATION_BOUNDS, house: viewAudit.HOUSE_BOUNDS,
    bounds: viewAudit.blueprintBounds(blueprint), total: blueprint.length, blocks: blueprint,
  });
  const merged = new Map();
  const merge = () => {
    for (const cell of collectHouseCells(ctx, blueprint)) {
      merged.set(`${cell.x},${cell.y},${cell.z}`, cell);
    }
  };
  merge();
  const visited = [];
  if (options.travel) {
    for (const point of AUDIT_VIEWPOINTS) {
      if (ctx.shouldStop()) break;
      try {
        await withTimeout(gotoPosition(ctx, point, 3), 45000, 'Jalan ke titik audit');
        visited.push(point);
      } catch {
        if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
      }
      merge();
    }
  }
  const cells = [...merged.values()];
  const report = viewAudit.auditVoxels({
    cells, blueprint, protectedZones: ensureDefaultProtectedZones(ctx.store),
  });
  report.cells = cells;
  report.visitedViewpoints = visited;
  report.scaffoldLedger = scaffoldLedger(ctx.store);
  return report;
}
function houseViewText(report, layers = [71, 75, 80, 84]) {
  const issueKeys = new Set([
    ...report.floatingScaffold.map((b) => `${b.x},${b.y},${b.z}`),
    ...report.indoorPlants.map((b) => `${b.x},${b.y},${b.z}`),
    ...report.ceilingHoles.map((b) => `${b.x},${b.y},${b.z}`),
  ]);
  const mapBounds = { x0: -40, x1: -14, y0: 70, y1: 85, z0: -185, z1: -163 };
  const parts = [viewAudit.formatAuditSummary(report),
    `Ledger scaffold sementara: ${report.scaffoldLedger ? report.scaffoldLedger.length : 0} blok.`];
  for (const y of layers) parts.push(viewAudit.renderTopDown(report.cells, mapBounds, y, issueKeys));
  parts.push(viewAudit.renderSide(report.cells, mapBounds, 'x', issueKeys));
  parts.push(viewAudit.renderSide(report.cells, mapBounds, 'z', issueKeys));
  parts.push('Legenda: # log, = planks, - slab, / stairs, G kaca, D pintu, F pagar, '
    + 'T torch, C chest, B bed, * sapling, d dirt, . air, ? belum terpindai, X masalah audit.');
  return parts.join('\n');
}
async function viewHouse(ctx, layer) {
  const report = await scanHouseArea(ctx, { travel: false });
  const layers = Number.isFinite(layer) ? [layer] : [71, 75, 80, 84];
  return { report, text: houseViewText(report, layers) };
}
async function auditHouse(ctx, options = {}) {
  const report = await scanHouseArea(ctx, { travel: options.travel !== false });
  ctx.store.setMemory('lastHouseAudit', {
    at: new Date().toISOString(),
    present: report.present, blueprintTotal: report.blueprintTotal,
    missing: report.missing.length, wrong: report.wrong.length,
    ceilingHoles: report.ceilingHoles.length,
    floatingScaffold: report.floatingScaffold.length,
    indoorPlants: report.indoorPlants.length,
    scaffoldLedger: report.scaffoldLedger.length,
  });
  ctx.store.event('task', `Audit rumah: ${viewAudit.formatAuditSummary(report).replace(/\n/g, ' | ')}`);
  return { report, text: houseViewText(report) };
}
function isAuditDigProtected(ctx, pos, name) {
  if (isProtectedPosition(pos, ensureDefaultProtectedZones(ctx.store))) return true;
  if (['chest', 'trapped_chest', 'barrel', 'bed'].includes(name) || /_bed$/.test(name || '')) return true;
  // Shelter/kasur/campfire lama dan chest bertumpuk tidak pernah dibongkar.
  if (pos.x >= 8 && pos.x <= 11 && pos.z >= -201 && pos.z <= -199) return true;
  if (Math.abs(pos.x - 14) <= 1 && Math.abs(pos.z + 193) <= 1) return true;
  return false;
}
async function placeScaffoldAt(ctx, pos) {
  const existing = ctx.bot.blockAt(pos);
  if (existing && existing.name !== 'air') return viewAudit.isScaffoldLike(existing.name);
  const item = chooseScaffoldItem(ctx.bot.inventory.items());
  if (!item) return false;
  const validation = scaffoldMod.validateScaffoldPlacement(pos, {
    footprint: viewAudit.FOUNDATION_BOUNDS,
    ledger: scaffoldLedger(ctx.store),
    limit: 32,
    material: item.name,
    blueprintMaterials: houseMaterialCounts(modernHousePlan()),
    protectedZones: ensureDefaultProtectedZones(ctx.store),
  });
  if (!validation.ok) {
    ctx.store.event('warning', `Scaffold ditolak di ${pos.x},${pos.y},${pos.z}: ${validation.reason}`);
    return false;
  }
  const result = await cellActions.placeCell(ctx, { x: pos.x, y: pos.y, z: pos.z, name: item.name }, {
    item: item.name,
    isProtected: (p2) => isProtectedPosition(p2, ensureDefaultProtectedZones(ctx.store)),
  });
  if (!result.ok) return false;
  recordScaffold(ctx, pos, item.name);
  return true;
}
async function buildScaffoldStairs(ctx, target) {
  const topY = target.y - 1;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    // Tanah di ujung tangga: blok padat teratas pada kolom awal.
    let groundY = null;
    for (let y = Math.min(topY, 76); y >= 62; y -= 1) {
      const b = ctx.bot.blockAt(new Vec3(target.x + dx * 14, y, target.z + dz * 14));
      if (isSolid(b)) { groundY = y; break; }
    }
    if (groundY === null) continue;
    const steps = [];
    const count = topY - groundY;
    if (count < 2 || count > 16) continue;
    let ok = true;
    for (let i = 1; i <= count; i += 1) {
      const pos = new Vec3(target.x + dx * (count - i + 1), groundY + i, target.z + dz * (count - i + 1));
      const existing = ctx.bot.blockAt(pos);
      if (existing && existing.name !== 'air' && !viewAudit.isScaffoldLike(existing.name)) { ok = false; break; }
      steps.push(pos);
    }
    if (!ok) continue;
    try {
      await withTimeout(gotoPosition(ctx,
        { x: target.x + dx * (count + 2), y: groundY + 1, z: target.z + dz * (count + 2) }, 2),
      30000, 'Jalan ke tangga scaffold audit');
    } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); continue; }
    const placed = [];
    for (const pos of steps) {
      if (ctx.shouldStop()) break;
      try {
        await withTimeout(gotoPosition(ctx, { x: pos.x, y: pos.y, z: pos.z }, 2),
          15000, 'Naik tangga scaffold audit');
      } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
      const done = await placeScaffoldAt(ctx, pos).catch(() => false);
      if (!done) { ok = false; break; }
      placed.push(pos);
    }
    if (ok && placed.length === steps.length) return placed;
    await descendScaffoldStairs(ctx, placed).catch(() => {});
  }
  return null;
}
async function descendScaffoldStairs(ctx, steps) {
  const sorted = [...(steps || [])].sort((a, b) => b.y - a.y);
  for (let i = 0; i < sorted.length; i += 1) {
    const step = sorted[i];
    const lower = sorted[i + 1];
    try {
      if (lower) {
        await withTimeout(gotoPosition(ctx, { x: lower.x, y: lower.y + 1, z: lower.z }, 0),
          15000, 'Turun tangga scaffold audit');
      }
      const block = ctx.bot.blockAt(step);
      if (block && block.name !== 'air' && viewAudit.isScaffoldLike(block.name)) {
        const feet = toVec3(ctx.bot.entity.position);
        if (!(feet.x === step.x && feet.z === step.z && feet.y === step.y + 1)) {
          await equipBestTool(ctx, block).catch(() => {});
          await ctx.bot.lookAt(step.offset(0.5, 0.5, 0.5), true);
          await withTimeout(ctx.bot.dig(ctx.bot.blockAt(step)), 15000, 'Bongkar tangga scaffold audit');
        }
      }
    } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
    // Hapus dari ledger bila bloknya sudah hilang.
    const now = ctx.bot.blockAt(step);
    if (!now || now.name === 'air') {
      const ledger = (ctx.store.memory.scaffoldLedger || [])
        .filter((e) => !(e.x === step.x && e.y === step.y && e.z === step.z));
      ctx.store.setMemory('scaffoldLedger', ledger);
    }
  }
}
async function digBlockAt(ctx, target, options = {}) {
  const pos = new Vec3(target.x, target.y, target.z);
  let block = ctx.bot.blockAt(pos);
  if (!block || block.name === 'air') return 'absent';
  if (isAuditDigProtected(ctx, pos, block.name)) return 'protected';
  const dist = () => ctx.bot.entity.position.distanceTo(pos.offset(0.5, 0.5, 0.5));
  const onTarget = () => {
    const feet = toVec3(ctx.bot.entity.position);
    return feet.x === pos.x && feet.z === pos.z && feet.y === pos.y + 1;
  };
  if (dist() <= 6.5 && !onTarget()) {
    try {
      if (await digVerified(ctx, pos, 8000)) return 'removed';
      throw new Error(`Blok ${block.name} tidak hilang`);
    } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
  }
  if (dist() > 4.8 || onTarget()) {
    // Titik berdiri efisien: di bawah target plafon/scaffold (lantai di
    // bawahnya), di samping target, atau di atas blok scaffold tetangga.
    // Jangan naik ke target itu sendiri dan jangan bangun tangga baru;
    // dua hal itu membuat audit lama macet puluhan detik per blok.
    const stands = [];
    const seen = new Set();
    const addStand = (stand, priority) => {
      const key = `${stand.x},${stand.y},${stand.z}`;
      if (seen.has(key)) return;
      if (stand.x === pos.x && stand.z === pos.z && stand.y === pos.y + 1) return;
      if (!isSafeStand(ctx.bot, stand)) return;
      const eye = stand.offset(0.5, 1.62, 0.5);
      if (eye.distanceTo(pos.offset(0.5, 0.5, 0.5)) > 5.2) return;
      seen.add(key);
      stands.push({ stand, priority });
    };
    for (const dy of [-4, -3, -5, -2]) {
      for (let dx = -2; dx <= 2; dx += 1) for (let dz = -2; dz <= 2; dz += 1) {
        addStand(pos.offset(dx, dy, dz), dy === -4 ? 0 : 1);
      }
    }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [2, 0], [-2, 0], [0, 2], [0, -2],
      [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      for (const dy of [1, 0, -1]) addStand(pos.offset(dx, dy, dz), 2);
    }
    const center = { x: -28, z: -175 };
    stands.sort((a, b) => (a.priority - b.priority)
      || (ctx.bot.entity.position.distanceTo(a.stand)
        + Math.hypot(a.stand.x - center.x, a.stand.z - center.z) * 0.15)
      - (ctx.bot.entity.position.distanceTo(b.stand)
        + Math.hypot(b.stand.x - center.x, b.stand.z - center.z) * 0.15));
    let moved = false;
    for (const { stand } of stands.slice(0, options.fast ? 3 : 5)) {
      try {
        await withTimeout(gotoPosition(ctx, stand, 1), options.fast ? 5000 : 12000, 'Jalan ke titik bongkar');
        if (dist() <= 5.8 && !onTarget()) { moved = true; break; }
      } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
    }
    if (!moved && (dist() > 5.8 || onTarget())) {
      if (options.allowStairs && pos.y > Math.floor(ctx.bot.entity.position.y) + 4) {
        const stairs = await buildScaffoldStairs(ctx, pos).catch(() => null);
        if (stairs && stairs.length) {
          try {
            const top = stairs[stairs.length - 1];
            await withTimeout(gotoPosition(ctx, { x: top.x, y: top.y + 1, z: top.z }, 0),
              20000, 'Naik tangga scaffold audit');
          } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
          if (dist() <= 5.5 && !onTarget()) {
            const blockNow = ctx.bot.blockAt(pos);
            if (blockNow && blockNow.name !== 'air') {
              try {
                if (!(await digVerified(ctx, pos, 12000))) throw new Error(`Blok ${blockNow.name} tidak hilang`);
                await descendScaffoldStairs(ctx, stairs).catch(() => {});
                return 'removed';
              } catch { /* turun dan laporkan gagal di bawah */ }
            }
          }
          await descendScaffoldStairs(ctx, stairs).catch(() => {});
        }
      }
      return 'unreachable';
    }
  }
  block = ctx.bot.blockAt(pos);
  if (!block || block.name === 'air') return 'absent';
  if (!(await digVerified(ctx, pos, 12000))) throw new Error(`Blok ${block.name} di ${pos.x},${pos.y},${pos.z} tidak hilang setelah dig`);
  return 'removed';
}
async function cleanupScaffoldLedger(ctx) {
  const plan = scaffoldMod.cleanupPlan(
    ctx.store.memory.scaffoldLedger || [], modernHousePlan(),
    ensureDefaultProtectedZones(ctx.store));
  let removed = 0; let failed = 0; let absent = 0;
  const remaining = [];
  for (const entry of plan) {
    if (ctx.shouldStop()) { remaining.push(entry); continue; }
    const block = ctx.bot.blockAt(new Vec3(entry.x, entry.y, entry.z));
    if (!block || block.name === 'air') { absent += 1; continue; }
    if (!viewAudit.isScaffoldLike(block.name)) { absent += 1; continue; }
    try {
      const result = await digBlockAt(ctx, entry);
      if (result === 'removed') removed += 1;
      else if (result === 'absent') absent += 1;
      else { failed += 1; remaining.push(entry); }
    } catch {
      failed += 1; remaining.push(entry);
      if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
    }
  }
  ctx.store.setMemory('scaffoldLedger', remaining);
  if (removed) await collectDrops(ctx, 6).catch(() => 0);
  return { removed, failed, absent, remaining: remaining.length };
}
async function fixHouseAudit(ctx) {
  const before = await auditHouse(ctx, { travel: false });
  const report = before.report;
  const result = {
    scaffoldRemoved: 0, scaffoldFailed: 0, scaffoldByType: {},
    ledgerCleanup: null, indoorRemoved: 0, ceilingFilled: 0, ceilingFailed: 0,
    gardenPlanted: 0, gardenFailed: 0, cycles: 0,
  };
  const blueprint = modernHousePlan();
  const gardenTargets = blueprint.filter((b) => b.phase === 'garden');
  const keyOf = (b) => `${b.x},${b.y},${b.z}`;
  const distTo = (b) => ctx.bot.entity.position.distanceTo(new Vec3(b.x + 0.5, b.y + 0.5, b.z + 0.5));
  const gotoAudit = async (point, range = 1, ms = 25000) => {
    try { await withTimeout(gotoPosition(ctx, point, range), ms, 'Jalan audit rumah'); return true; }
    catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); return false; }
  };
  const enterHouse = async () => {
    const pos = ctx.bot.entity.position;
    const inside = pos.x >= -35 && pos.x <= -21 && pos.z >= -184 && pos.z <= -166 && pos.y >= 70;
    if (inside) return true;
    await gotoAudit({ x: 0, y: 69, z: -190 }, 2, 30000);
    await gotoAudit({ x: -10, y: 70, z: -175 }, 2, 30000);
    await gotoAudit({ x: -20, y: 71, z: -163 }, 2, 30000);
    await gotoAudit({ x: -28, y: 71, z: -163 }, 1, 30000);
    await gotoAudit({ x: -28, y: 71, z: -167 }, 1, 15000);
    return gotoAudit({ x: -28, y: 71, z: -175 }, 2, 20000);
  };
  // Kapak wajib ada agar bongkar planks/log tidak lambat.
  if (!ctx.bot.inventory.items().some((i) => /_axe$/.test(i.name))) {
    for (const pos of HOUSE_CHESTS) {
      await withdrawFromChestAt(ctx, pos, ['stone_axe', 'stone_pickaxe', 'stone_shovel', 'stone_sword', 'iron_axe', 'iron_pickaxe', 'wooden_axe', 'cobblestone', 'stick'], 64).catch(() => 0);
      if (ctx.bot.inventory.items().some((i) => /_axe$/.test(i.name))) break;
    }
    if (!ctx.bot.inventory.items().some((i) => /_axe$/.test(i.name))) {
      await ensureTools(ctx).catch(() => null);
    }
  }
  await enterHouse();

  let current = report;
  for (let cycle = 0; cycle < 12 && !ctx.shouldStop(); cycle += 1) {
    result.cycles = cycle + 1;
    let cycleProgress = 0;
    if (!ctx.bot.inventory.items().some((i) => /_axe$/.test(i.name))) {
      await ensureTools(ctx).catch(() => null);
    }
    // 1) Bongkar scaffold melayang dari layer terendah dan target terdekat.
    // Titik berdiri di bawah target; tanpa tangga scaffold baru.
    let scaffoldTargets = [...current.floatingScaffold];
    const failCount = new Map();
    for (let pass = 0; pass < 10 && scaffoldTargets.length && !ctx.shouldStop(); pass += 1) {
      scaffoldTargets.sort((a, b) => (a.y - b.y) || (distTo(a) - distTo(b)));
      let progressed = 0;
      const remaining = [];
      for (const target of scaffoldTargets) {
        if (ctx.shouldStop()) { remaining.push(target); continue; }
        const block = ctx.bot.blockAt(new Vec3(target.x, target.y, target.z));
        if (!block || block.name === 'air') { progressed += 1; continue; }
        if ((failCount.get(keyOf(target)) || 0) >= 1 && pass < 9) { remaining.push(target); continue; }
        // Target jauh: dekati dulu lewat lantai rumah/balkon terdekat.
        if (distTo(target) > 22) {
          const floorY = target.y >= 84 ? 81 : target.y >= 80 ? 76 : 71;
          await gotoAudit({ x: Math.max(-34, Math.min(-22, target.x)), y: floorY, z: Math.max(-183, Math.min(-167, target.z)) }, 2, 20000);
        }
        try {
          const dug = await digBlockAt(ctx, target, { fast: true, allowStairs: true });
          if (dug === 'removed') {
            progressed += 1; cycleProgress += 1;
            result.scaffoldRemoved += 1;
            result.scaffoldByType[target.name] = (result.scaffoldByType[target.name] || 0) + 1;
          } else if (dug === 'absent') progressed += 1;
          else {
            failCount.set(keyOf(target), (failCount.get(keyOf(target)) || 0) + 1);
            remaining.push(target);
          }
        } catch {
          failCount.set(keyOf(target), (failCount.get(keyOf(target)) || 0) + 1);
          remaining.push(target);
          if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
        }
      }
      scaffoldTargets = remaining;
      if (scaffoldTargets.length) {
        const rescanned = await scanHouseArea(ctx, { travel: false }).catch(() => null);
        if (rescanned) { current = rescanned; scaffoldTargets = rescanned.floatingScaffold; }
      }
      if (!progressed) {
        // Pindah lantai lalu coba lagi; jangan berhenti pada kegagalan pertama.
        const floors = [{ x: -28, y: 71, z: -175 }, { x: -28, y: 76, z: -175 }, { x: -28, y: 81, z: -172 }];
        await gotoAudit(floors[pass % floors.length], 1, 20000);
        if (pass >= 2) break;
      }
    }
    result.scaffoldRemaining = scaffoldTargets.length;
    result.scaffoldFailed = scaffoldTargets.length;
    result.ledgerCleanup = await cleanupScaffoldLedger(ctx)
      .catch((e) => ({ removed: 0, failed: 0, remaining: scaffoldLedger(ctx.store).length, error: e.message }));

    // 2) Cabut sakura/planter di dalam fondasi, termasuk pohon sakura yang
    // sudah tumbuh di dalam rumah. Sakura taman di luar fondasi tidak disentuh.
    const indoorTree = (current.extraInside || []).filter((b) => /^cherry_(log|leaves|sapling)$/.test(b.name));
    const indoorTargets = [...current.indoorPlants, ...current.indoorPlanters, ...indoorTree]
      .filter((b, i, arr) => arr.findIndex((x) => keyOf(x) === keyOf(b)) === i)
      .sort((a, b) => (/leaves/.test(a.name) ? 1 : 0) - (/leaves/.test(b.name) ? 1 : 0) || a.y - b.y);
    for (const target of indoorTargets) {
      if (ctx.shouldStop()) break;
      const block = ctx.bot.blockAt(new Vec3(target.x, target.y, target.z));
      if (!block || block.name === 'air') continue;
      try {
        const dug = await digBlockAt(ctx, target, { fast: true, allowStairs: true });
        if (dug === 'removed') { result.indoorRemoved += 1; cycleProgress += 1; }
      } catch { if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); }
    }
    await collectDrops(ctx, 8).catch(() => 0);

    // 3) Tutup bolong plafon/atap. Urutan layer bawah ke atas dan lubang
    // yang punya blok referensi tetangga dulu, beberapa putaran.
    const rescanned2 = await scanHouseArea(ctx, { travel: false }).catch(() => null);
    if (rescanned2) current = rescanned2;
    let fillTargets = [...current.ceilingHoles];
    if (fillTargets.length) {
      await prepareHouseMaterials(ctx, [...fillTargets, ...gardenTargets]).catch(() => null);
      await enterHouse();
    }
    const fillFail = new Map();
    for (let pass = 0; pass < 8 && fillTargets.length && !ctx.shouldStop(); pass += 1) {
      const adjacency = (b) => [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,-1,0],[0,1,0]]
        .filter(([dx,dy,dz]) => isSolid(ctx.bot.blockAt(new Vec3(b.x+dx, b.y+dy, b.z+dz)))).length;
      fillTargets.sort((a, b) => (a.y - b.y) || (adjacency(b) - adjacency(a)) || (distTo(a) - distTo(b)));
      let progressed = 0;
      const remaining = [];
      for (const target of fillTargets) {
        if (ctx.shouldStop()) { remaining.push(target); continue; }
        const existing = ctx.bot.blockAt(new Vec3(target.x, target.y, target.z));
        if (existing && existing.name === target.name) { progressed += 1; continue; }
        if ((fillFail.get(keyOf(target)) || 0) >= 1 && pass < 7) { remaining.push(target); continue; }
        try {
          let placed = await placeHouseBlock(ctx, target, { fast: true });
          if (placed === 'occupied') {
            const dug = await digBlockAt(ctx, target, { fast: true });
            if (dug === 'removed' || dug === 'absent') placed = await placeHouseBlock(ctx, target, { fast: true });
          }
          if (placed === 'missing') {
            await prepareHouseMaterials(ctx, [target, ...gardenTargets]).catch(() => null);
            await enterHouse();
            placed = await placeHouseBlock(ctx, target, { fast: true });
          }
          if (placed === 'placed' || placed === 'already') {
            progressed += 1; cycleProgress += 1; result.ceilingFilled += 1;
          } else {
            fillFail.set(keyOf(target), (fillFail.get(keyOf(target)) || 0) + 1);
            remaining.push(target);
          }
        } catch {
          fillFail.set(keyOf(target), (fillFail.get(keyOf(target)) || 0) + 1);
          remaining.push(target);
          if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
        }
      }
      fillTargets = remaining;
      if (fillTargets.length) {
        const rescanned = await scanHouseArea(ctx, { travel: false }).catch(() => null);
        if (rescanned) { current = rescanned; fillTargets = rescanned.ceilingHoles; }
      }
      if (!progressed && pass >= 2) break;
    }
    result.ceilingRemaining = fillTargets.length;
    result.ceilingFailed = fillTargets.length;

    // 4) Sakura taman halaman luar fondasi.
    result.gardenPlanted = 0; result.gardenFailed = 0;
    for (const target of gardenTargets) {
      if (ctx.shouldStop()) break;
      const existing = ctx.bot.blockAt(new Vec3(target.x, target.y, target.z));
      if (existing && existing.name === target.name) { result.gardenPlanted += 1; continue; }
      try {
        let placed = await placeHouseBlock(ctx, target, { fast: true });
        if (placed === 'missing') {
          await collectDrops(ctx, 8).catch(() => 0);
          await prepareHouseMaterials(ctx, gardenTargets).catch(() => null);
          placed = await placeHouseBlock(ctx, target, { fast: true });
        }
        if (placed === 'placed' || placed === 'already') { result.gardenPlanted += 1; cycleProgress += 1; }
        else result.gardenFailed += 1;
      } catch {
        result.gardenFailed += 1;
        if (ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null);
      }
    }

    const afterCycle = await scanHouseArea(ctx, { travel: false }).catch(() => null);
    if (afterCycle) current = afterCycle;
    ctx.store.event('task', `Audit fix siklus ${cycle + 1}: scaffold sisa ${current.floatingScaffold.length}, `
      + `bolong plafon sisa ${current.ceilingHoles.length}, sapling dalam sisa ${current.indoorPlants.length}, `
      + `sakura taman ${result.gardenPlanted}/${gardenTargets.length}`);
    if (!current.floatingScaffold.length && !current.ceilingHoles.length
      && !current.indoorPlants.length && result.gardenPlanted >= gardenTargets.length) break;
    if (!cycleProgress) break;
  }

  // Repair umum missing/wrong (dinding, kaca, pintu, tangga, interior),
  // bukan hanya scaffold/plafon/sakura.
  const compiled = compileHouseBlueprint(blueprint);
  const generalRepair = await repairCompiled(ctx, compiled,
    (c, t) => placeHouseBlock(c, t, { fast: true }));
  result.generalRepairRounds = generalRepair.rounds;
  result.generalMismatches = generalRepair.audit.missing.length
    + generalRepair.audit.wrong.length + generalRepair.audit.airFilled.length;
  const after = await auditHouse(ctx, { travel: false });
  result.before = {
    floatingScaffold: report.floatingScaffold.length,
    ceilingHoles: report.ceilingHoles.length,
    indoorPlants: report.indoorPlants.length,
  };
  result.after = {
    floatingScaffold: after.report.floatingScaffold.length,
    ceilingHoles: after.report.ceilingHoles.length,
    indoorPlants: after.report.indoorPlants.length,
    missing: after.report.missing.length,
    wrong: after.report.wrong.length,
    present: after.report.present,
    blueprintTotal: after.report.blueprintTotal,
  };
  result.text = `${viewAudit.formatAuditSummary(after.report)}\n`
    + `Perbaikan: scaffold dibongkar ${result.scaffoldRemoved} ${JSON.stringify(result.scaffoldByType)} `
    + `(sisa ${result.after.floatingScaffold}), ledger ${JSON.stringify(result.ledgerCleanup)}, `
    + `tanaman/planter/pohon dalam dicabut ${result.indoorRemoved}, `
    + `bolong plafon ditutup ${result.ceilingFilled} (sisa ${result.after.ceilingHoles}), `
    + `sakura taman ${result.gardenPlanted}/${gardenTargets.length} (gagal ${result.gardenFailed}), `
    + `siklus ${result.cycles}.`;
  ctx.store.event('task', `Perbaikan audit rumah: ${result.text.replace(/\n/g, ' | ')}`);
  return result;
}


async function rescueUser(ctx,target){
  const user={x:Math.floor(target.x),y:Math.floor(target.y),z:Math.floor(target.z)};
  let dug=0,failed=0;
  const clear=async(pos)=>{
    if(ctx.shouldStop()) return false;
    const block=ctx.bot.blockAt(pos);
    if(!block||['air','cave_air','void_air','water'].includes(block.name)) return true;
    if(/bedrock|lava/.test(block.name)) return false;
    try{ await equipBestTool(ctx,block).catch(()=>{}); await ctx.bot.lookAt(pos.offset(0.5,0.5,0.5),true); await withTimeout(ctx.bot.dig(ctx.bot.blockAt(pos)),15000,'Rescue gali samping'); dug++; return true; }
    catch(e){ failed++; ctx.store.event('warning',`Rescue gagal gali ${pos.x} ${pos.y} ${pos.z}: ${e.message}`); return false; }
  };
  // Tangga turun langsung menuju user: tiap langkah maju menyamping
  // 1 blok dan turun 1 blok, gali blok kaki/kepala di depan.
  for(let guard=0;guard<80 && Math.floor(ctx.bot.entity.position.y)>user.y;guard++){
    if(ctx.shouldStop()) break;
    const feet=ctx.bot.entity.position.floored();
    let dx=Math.sign(user.x-feet.x), dz=Math.sign(user.z-feet.z);
    if(Math.abs(user.x-feet.x)<=1 && Math.abs(user.z-feet.z)<=1){ dx=guard%2?1:-1; dz=0; }
    else if(Math.abs(user.x-feet.x)>=Math.abs(user.z-feet.z)) dz=0; else dx=0;
    const target=new Vec3(feet.x+dx,feet.y-1,feet.z+dz);
    await clear(target.offset(0,2,0)); await clear(target.offset(0,1,0)); await clear(target);
    try{ await ctx.bot.lookAt(target.offset(0.5,0.5,0.5),true); ctx.bot.setControlState('forward',true); ctx.bot.setControlState('sprint',true); await sleep(900); }
    finally{ ctx.bot.setControlState('forward',false); ctx.bot.setControlState('sprint',false); }
    if(Math.floor(ctx.bot.entity.position.y)>=feet.y){
      // Masih sejajar: gali blok di bawah kaki sendiri lalu jatuh 1.
      await clear(ctx.bot.entity.position.floored().offset(0,-1,0)); await sleep(400);
    }
  }
  // Terowongan samping y user menuju x+1, bebaskan kayu di sekitar user.
  const tunnel=[]; { let cx=Math.floor(ctx.bot.entity.position.x),cz=Math.floor(ctx.bot.entity.position.z);
    while(cx!==user.x+1){cx+=Math.sign(user.x+1-cx);tunnel.push(new Vec3(cx,user.y,cz));}
    while(cz!==user.z){cz+=Math.sign(user.z-cz);tunnel.push(new Vec3(cx,user.y,cz));} }
  for(const feet of tunnel){
    if(ctx.shouldStop()) break;
    await clear(feet.offset(0,1,0)); await clear(feet);
    await gotoPosition(ctx,feet,0).catch(()=>{ if(ctx.bot.pathfinder) ctx.bot.pathfinder.setGoal(null); });
  }
  for(const pos of [new Vec3(user.x+1,user.y+2,user.z),new Vec3(user.x,user.y+2,user.z),new Vec3(user.x+1,user.y+1,user.z),new Vec3(user.x-1,user.y+1,user.z),new Vec3(user.x,user.y+1,user.z-1),new Vec3(user.x,user.y+1,user.z+1)]){
    const b=ctx.bot.blockAt(pos); if(b&&/(_log|_wood|_planks|leaves)$/.test(b.name)) await clear(pos);
  }
  await collectDrops(ctx,4).catch(()=>0);
  const dropped=[];
  const toss=async(pred)=>{
    const item=ctx.bot.inventory.items().find(pred); if(!item) return;
    try{ await ctx.bot.lookAt(new Vec3(user.x+0.5,user.y+0.5,user.z+0.5),true); await ctx.bot.tossStack(item); dropped.push(item.name); }catch{}
  };
  const botPos=ctx.bot.entity.position; if(Math.hypot(botPos.x-user.x,botPos.z-user.z)<=3 && Math.abs(botPos.y-user.y)<=3){ await toss(i=>i.name==='iron_pickaxe'); if(!dropped.length) await toss(i=>i.name==='stone_pickaxe');
  await toss(i=>['cobblestone','cobbled_deepslate','stone'].includes(i.name));
  if(dropped.length<2) await toss(i=>/_planks$/.test(i.name)); }
  const pos=ctx.bot.entity.position;
  return {dug,failed,dropped,position:{x:pos.x,y:pos.y,z:pos.z},user};
}

async function climbOut(ctx,targetY){
  let dug=0,failed=0;
  const clear=async(pos)=>{if(ctx.shouldStop())return false;const b=ctx.bot.blockAt(pos); if(!b||['air','cave_air','void_air','water'].includes(b.name))return true;
    try{await equipBestTool(ctx,b).catch(()=>{});await ctx.bot.lookAt(pos.offset(0.5,0.5,0.5),true);await withTimeout(ctx.bot.dig(ctx.bot.blockAt(pos)),20000,'Climb gali');dug++;return true;}
    catch(e){failed++;ctx.store.event('warning',`Climb gagal ${pos.x} ${pos.y} ${pos.z}: ${e.message}`);return false;}};
  for(let guard=0;guard<80 && Math.floor(ctx.bot.entity.position.y)<targetY;guard++){
    if(ctx.shouldStop())break;
    const feet=ctx.bot.entity.position.floored();
    const dir=[[1,0],[0,1],[-1,0],[0,-1]][guard%4];
    const target=new Vec3(feet.x+dir[0],feet.y+1,feet.z+dir[1]);
    await clear(target.offset(0,1,0)); await clear(target);
    try{await ctx.bot.lookAt(target.offset(0.5,0.5,0.5),true);ctx.bot.setControlState('forward',true);ctx.bot.setControlState('jump',true);await sleep(900);}
    finally{ctx.bot.setControlState('forward',false);ctx.bot.setControlState('jump',false);}
  }
  const pos=ctx.bot.entity.position; return {dug,failed,position:{x:pos.x,y:pos.y,z:pos.z}};
}

module.exports = {
  sleep,
  toVec3,
  inventoryItems,
  hostileNearby,
  gotoPosition,
  followPlayer,
  collectDrops,
  eatIfNeeded,
  depositInventory,
  ownChestDeposit,
  mineOneBlock,
  buildBlueprint,
  retreatHome,
  huntAnimals,
  isHuntable,
  selectHuntTarget,
  normalizeEntityName,
  scanEntities,
  huntableRejection,
  OPERATION_MIN_DISTANCE_FROM_HOME,
  DEFAULT_HOME_POSITION,
  horizontalDistance,
  isOperationTarget,
  HUNTABLE_NAMES,
  chooseFoodItem,
  isBedBlock,
  selectBedBlock,
  isLogBlock,
  isStoneBlock,
  selectGatherBlock,
  isDirtGatherBlock,
  selectDirtGatherBlock,
  dirtGatherTravelWaypoint,
  useBed,
  gatherDirt,
  gatherMaterials,
  isChestBlock,
  selectChestBlock,
  findAndSetStorage,
  WOOD_TYPES,
  normalizeWoodType,
  woodTypeOfLog,
  parseGatherArgs,
  DEFAULT_PROTECTED_ZONES,
  isProtectedPosition,
  ensureDefaultProtectedZones,
  shouldDeposit,
  gatherResultCount,
  RAW_MEAT,
  rawMeatCount,
  armorToEquip,
  equipArmor,
  isCraftable,
  recipeNeeds,
  planCraft,
  missingTools,
  craftItem,
  ensureTools,
  cookMeat,
  isLeavesBlock,
  isUnstuckDiggable,
  selectUnstuckDigTargets,
  chooseScaffoldItem,
  isMovementTask,
  isStuckMovement,
  nearbyBlockSummary,
  unstuck,
  parsePlantArgs,
  plantGridOffsets,
  isPlantSpot,
  selectPlantSpots,
  plantSaplings,
  isBaseClearTarget,
  selectClearTarget,
  clearBaseTrees,
  FLATTEN_GROUND_Y,
  FLATTEN_FEET_Y,
  FLATTEN_BEE_ZONES,
  parseFlattenArgs,
  isFlattenExcludedColumn,
  isFlattenDigBlock,
  planFlattenColumn,
  planFlattenArea,
  chooseFlattenFillItem,
  flattenFillCount,
  flattenFillAllowance,
  flattenBaseYard,
  summarizeFoundation,
  surveyHouseSite,
  HOUSE,
  modernHousePlan,
  compileHouseBlueprint,
  repairCompiled,
  auditCompiledNow,
  sleepCtx,
  houseMaterialCounts,
  buildModernHouse,
  teardownModernHouse,
  gatherSand,
  smeltItem,
  scaffoldLedger,
  recordScaffold,
  recordScaffoldFromBlockUpdate,
  collectHouseCells,
  scanHouseArea,
  houseViewText,
  viewHouse,
  auditHouse,
  digBlockAt,
  cleanupScaffoldLedger,
  fixHouseAudit,
  buildPlanner,
  rescueUser,
  climbOut,
};

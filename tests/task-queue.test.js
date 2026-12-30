'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  TaskQueue,
  TaskBusyError,
  TaskStuckError,
  createAbortError,
  isAbortError,
} = require('../src/task-queue');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Tugas kooperatif: jalan sampai di-abort, lalu "membersihkan diri"
// selama cleanupMs sebelum benar-benar selesai.
function cooperative(order, label, cleanupMs = 20) {
  return (ctx) => new Promise((resolve) => {
    order.push(`${label}:start`);
    ctx.signal.addEventListener('abort', () => {
      order.push(`${label}:abort`);
      setTimeout(() => {
        order.push(`${label}:cleaned`);
        resolve(`${label}-result`);
      }, cleanupMs);
    }, { once: true });
  });
}

test('replace menunggu wind-down tugas lama sebelum mulai', async () => {
  const order = [];
  const events = [];
  const halts = [];
  const queue = new TaskQueue({
    windDownMs: 1000,
    onEvent: (event) => events.push(event.type),
    onHalt: (info) => halts.push(info),
  });

  const first = queue.run('mine', cooperative(order, 'mine', 30));
  const firstRejected = assert.rejects(first, (error) => isAbortError(error));
  await sleep(5);

  const second = queue.run('deposit', async (ctx) => {
    order.push('deposit:start');
    return { generation: ctx.generation, id: ctx.id };
  });

  // Selama wind-down, tugas lama masih current dan deposit belum mulai.
  assert.equal(queue.current.name, 'mine');
  assert.equal(queue.current.state, 'stopping');
  assert.deepEqual(queue.queued.map((task) => [task.name, task.state]), [['deposit', 'pending']]);
  assert.deepEqual(order, ['mine:start', 'mine:abort']);

  const result = await second;
  await firstRejected;
  assert.deepEqual(order, ['mine:start', 'mine:abort', 'mine:cleaned', 'deposit:start']);
  assert.equal(result.generation, 2);
  assert.equal(result.id, 2);
  assert.equal(queue.current, null);
  assert.equal(queue.snapshot().state, 'idle');
  assert.equal(queue.snapshot().lastTask.name, 'deposit');
  assert.equal(queue.snapshot().lastTask.outcome, 'completed');
  assert.deepEqual(halts.map((halt) => [halt.phase, halt.task.name]), [['abort', 'mine']]);
  assert.ok(events.includes('stopping'));
  assert.ok(events.includes('aborted'));
});

test('queue menjalankan tugas FIFO satu per satu', async () => {
  const order = [];
  const queue = new TaskQueue({ windDownMs: 1000 });
  const gate = deferred();

  const a = queue.run('a', async () => { order.push('a:start'); await gate.promise; order.push('a:end'); return 'A'; });
  const b = queue.run('b', async () => { order.push('b:start'); return 'B'; }, { mode: 'queue' });
  const c = queue.run('c', async () => { order.push('c:start'); return 'C'; }, { mode: 'queue' });

  assert.equal(queue.current.name, 'a');
  assert.deepEqual(queue.queued.map((task) => task.name), ['b', 'c']);
  assert.deepEqual(order, ['a:start']);

  gate.resolve();
  assert.deepEqual(await Promise.all([a, b, c]), ['A', 'B', 'C']);
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'c:start']);
  assert.equal(queue.snapshot().generation, 3);
  assert.equal(queue.busy, false);
});

test('reject menolak saat sibuk tanpa memanggil fn, jalan saat idle', async () => {
  const queue = new TaskQueue();
  const gate = deferred();
  let called = false;

  const a = queue.run('a', async () => { await gate.promise; return 'A'; });
  await assert.rejects(
    queue.run('b', async () => { called = true; }, { mode: 'reject' }),
    (error) => error instanceof TaskBusyError && error.code === 'TASK_BUSY' && error.current.name === 'a',
  );
  assert.equal(called, false);

  gate.resolve();
  assert.equal(await a, 'A');
  assert.equal(await queue.run('b', async () => 'B', { mode: 'reject' }), 'B');
});

test('stop mengosongkan antrean, abort current, dan menunggu wind-down', async () => {
  const order = [];
  const queue = new TaskQueue({ windDownMs: 1000 });

  const a = queue.run('a', cooperative(order, 'a', 30));
  const aRejected = assert.rejects(a, (error) => isAbortError(error));
  const b = queue.run('b', async () => { order.push('b:start'); }, { mode: 'queue' });
  const c = queue.run('c', async () => { order.push('c:start'); }, { mode: 'queue' });
  const bRejected = assert.rejects(b, (error) => isAbortError(error) && error.reason === 'owner stop');
  const cRejected = assert.rejects(c, (error) => isAbortError(error));

  let stopResolved = false;
  const stopping = queue.stop('owner stop').then((result) => { stopResolved = true; return result; });

  await sleep(10);
  assert.equal(stopResolved, false, 'stop belum boleh selesai selama wind-down');
  assert.deepEqual(queue.queued, []);
  assert.equal(queue.current.name, 'a');
  assert.equal(queue.current.state, 'stopping');

  const result = await stopping;
  await Promise.all([aRejected, bRejected, cRejected]);
  assert.deepEqual(
    { stopped: result.stopped, stuck: result.stuck, cancelled: result.cancelled, current: result.current },
    { stopped: true, stuck: false, cancelled: 2, current: null },
  );
  assert.deepEqual(order, ['a:start', 'a:abort', 'a:cleaned']);
  assert.equal(queue.snapshot().state, 'idle');
  assert.equal(queue.snapshot().lastTask.outcome, 'aborted');

  // stop saat idle langsung selesai.
  assert.deepEqual(await queue.stop('lagi'), {
    stopped: true, stuck: false, reason: 'lagi', cancelled: 0, current: null,
  });
});

test('wind-down timeout: pengganti tidak dimulai dan stuck dilaporkan', async () => {
  const events = [];
  const halts = [];
  const queue = new TaskQueue({
    windDownMs: 30,
    onEvent: (event) => events.push(event),
    onHalt: (info) => halts.push(info),
  });
  const gate = deferred();
  let replacementStarted = false;

  // Tugas lama mengabaikan abort sepenuhnya.
  const stuckTask = queue.run('stuck', async () => { await gate.promise; return 'late'; });
  const stuckRejected = assert.rejects(stuckTask, (error) => isAbortError(error));

  await assert.rejects(
    queue.run('replacement', async () => { replacementStarted = true; }),
    (error) => error instanceof TaskStuckError
      && error.code === 'TASK_STUCK'
      && error.current.name === 'stuck'
      && error.waitingFor === 'replacement',
  );

  assert.equal(replacementStarted, false);
  const snapshot = queue.snapshot();
  assert.equal(snapshot.state, 'stuck');
  assert.equal(snapshot.current.name, 'stuck');
  assert.equal(snapshot.current.stuck, true);
  assert.deepEqual(snapshot.queued, []);
  assert.ok(events.some((event) => event.type === 'stuck' && event.task.name === 'stuck'));
  assert.deepEqual(halts.map((halt) => halt.phase), ['abort', 'stuck']);

  // Tugas antre sesudah stuck tetap tidak boleh overlap; ia menunggu
  // tugas lama benar-benar selesai.
  const queued = queue.run('queued', async () => 'queued-result', { mode: 'queue' });
  await sleep(20);
  assert.equal(queue.current.name, 'stuck');

  gate.resolve();
  await stuckRejected;
  assert.equal(await queued, 'queued-result');
  assert.equal(replacementStarted, false, 'pengganti yang ditolak stuck tidak pernah dimulai');
  assert.equal(queue.snapshot().state, 'idle');
  assert.equal(queue.snapshot().lastTask.name, 'queued');
});

test('stop yang timeout melaporkan stuck dan current tetap tercatat', async () => {
  const queue = new TaskQueue({ windDownMs: 25 });
  const gate = deferred();
  const a = queue.run('a', async () => { await gate.promise; return 'late'; });
  const aRejected = assert.rejects(a, (error) => isAbortError(error));

  const result = await queue.stop('death');
  assert.equal(result.stopped, false);
  assert.equal(result.stuck, true);
  assert.equal(result.current.name, 'a');
  assert.equal(queue.snapshot().state, 'stuck');

  gate.resolve();
  await aRejected;
  await sleep(5);
  assert.equal(queue.current, null);
  assert.equal(queue.snapshot().lastTask.outcome, 'aborted');
  // Antrean tidak rusak permanen setelah stuck.
  assert.equal(await queue.run('b', async () => 'B'), 'B');
});

test('penyelesaian dan heartbeat terlambat tidak menimpa tugas sekarang', async () => {
  const queue = new TaskQueue({ windDownMs: 1000 });
  let oldCtx;
  const order = [];

  const old = queue.run('old', (ctx) => new Promise((resolve) => {
    oldCtx = ctx;
    ctx.step('mining');
    ctx.signal.addEventListener('abort', () => {
      setTimeout(() => { order.push('old:late-return'); resolve('late-value'); }, 20);
    }, { once: true });
  }));
  // Nilai return terlambat setelah abort dibuang: promise menolak abort.
  const oldRejected = assert.rejects(old, (error) => isAbortError(error));

  const gate = deferred();
  const current = queue.run('current', async (ctx) => {
    order.push('current:start');
    ctx.step('building', { block: 'oak_planks' });
    await gate.promise;
    return 'done';
  });

  await sleep(40);
  assert.deepEqual(order, ['old:late-return', 'current:start']);
  assert.equal(queue.current.name, 'current');
  assert.equal(queue.current.step, 'building');
  assert.equal(queue.snapshot().lastTask.name, 'old');
  assert.equal(queue.snapshot().lastTask.outcome, 'aborted');

  // Heartbeat/step dari ctx tugas lama diabaikan.
  assert.equal(oldCtx.heartbeat('zombie'), false);
  assert.equal(oldCtx.step('zombie-step'), false);
  assert.equal(queue.current.name, 'current');
  assert.equal(queue.current.step, 'building');
  assert.deepEqual(queue.current.detail, { block: 'oak_planks' });

  gate.resolve();
  assert.equal(await current, 'done');
  await oldRejected;
  assert.equal(queue.snapshot().lastTask.name, 'current');
  assert.equal(queue.snapshot().lastTask.outcome, 'completed');
});

test('replace membatalkan antrean dan pending yang digantikan lagi', async () => {
  const order = [];
  const queue = new TaskQueue({ windDownMs: 1000 });

  const a = queue.run('a', cooperative(order, 'a', 30));
  const aRejected = assert.rejects(a, (error) => isAbortError(error));
  const queuedTask = queue.run('queued', async () => { order.push('queued:start'); }, { mode: 'queue' });
  const queuedRejected = assert.rejects(queuedTask, (error) => isAbortError(error));

  const firstReplace = queue.run('first-replace', async () => { order.push('first-replace:start'); });
  const firstReplaceRejected = assert.rejects(firstReplace, (error) => isAbortError(error));
  const secondReplace = queue.run('second-replace', async () => {
    order.push('second-replace:start');
    return 'second';
  });

  assert.equal(await secondReplace, 'second');
  await Promise.all([aRejected, queuedRejected, firstReplaceRejected]);
  assert.deepEqual(order, ['a:start', 'a:abort', 'a:cleaned', 'second-replace:start']);
});

test('ctx: signal, shouldStop, throwIfStopped, heartbeat, step, snapshot', async () => {
  const queue = new TaskQueue({ windDownMs: 1000 });
  const gate = deferred();
  let seenCtx;

  const task = queue.run('mine', async (ctx) => {
    seenCtx = ctx;
    assert.equal(ctx.name, 'mine');
    assert.equal(ctx.generation, 1);
    assert.equal(ctx.shouldStop(), false);
    ctx.throwIfStopped();
    assert.equal(ctx.step('cari blok'), true);
    assert.equal(ctx.heartbeat({ count: 3 }), true);
    await gate.promise;
    ctx.throwIfStopped();
    return 'tidak sampai sini';
  });
  const taskRejected = assert.rejects(task, (error) => (
    isAbortError(error) && error.code === 'TASK_ABORTED' && error.reason === 'owner stop'
  ));

  const snapshot = queue.snapshot();
  assert.equal(snapshot.state, 'running');
  assert.equal(snapshot.current.step, 'cari blok');
  assert.deepEqual(snapshot.current.detail, { count: 3 });
  assert.equal(typeof snapshot.current.heartbeatAgeMs, 'number');
  assert.equal(typeof snapshot.current.elapsedMs, 'number');
  assert.doesNotThrow(() => JSON.stringify(snapshot));

  const stopping = queue.stop('owner stop');
  assert.equal(seenCtx.shouldStop(), true);
  assert.equal(seenCtx.signal.aborted, true);
  assert.equal(seenCtx.signal.reason.code, 'TASK_ABORTED');
  gate.resolve();
  assert.equal((await stopping).stopped, true);
  await taskRejected;
});

test('error fn diteruskan, lastTask failed, antrean lanjut', async () => {
  const queue = new TaskQueue();
  const boom = new Error('pathfinder gagal');
  const a = queue.run('a', async () => { throw boom; });
  const b = queue.run('b', async () => 'B', { mode: 'queue' });

  await assert.rejects(a, (error) => error === boom);
  assert.equal(await b, 'B');
  assert.equal(queue.snapshot().lastTask.name, 'b');

  const c = queue.run('c', async () => { throw boom; });
  await assert.rejects(c, (error) => error === boom);
  assert.equal(queue.snapshot().lastTask.outcome, 'failed');
  assert.equal(queue.snapshot().lastTask.error.message, 'pathfinder gagal');
  assert.equal(queue.current, null);
});

test('helper abort dan validasi argumen', async () => {
  const error = createAbortError('tes', { id: 7, name: 'mine' });
  assert.equal(error.name, 'AbortError');
  assert.equal(error.code, 'TASK_ABORTED');
  assert.equal(error.reason, 'tes');
  assert.equal(error.taskId, 7);
  assert.equal(isAbortError(error), true);
  assert.equal(isAbortError(new Error('lain')), false);
  assert.equal(isAbortError(null), false);

  const queue = new TaskQueue();
  assert.throws(() => queue.run('', async () => {}), TypeError);
  assert.throws(() => queue.run('x', null), TypeError);
  assert.throws(() => queue.run('x', async () => {}, { mode: 'paksa' }), TypeError);
  assert.throws(() => new TaskQueue({ windDownMs: -1 }), TypeError);
  assert.equal(queue.busy, false);
  assert.equal(await queue.run('ok', async () => 42), 42);
});

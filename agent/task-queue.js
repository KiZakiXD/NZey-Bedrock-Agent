'use strict';

// Antrean tugas satu-aktif untuk bot.
//
// Masalah yang diselesaikan modul ini: pola lama "tandai tugas lama batal,
// langsung null-kan currentTask, mulai tugas baru" membuat dua tugas bisa
// berjalan bersamaan (tugas lama yang masih membersihkan diri / menunggu
// pathfinder tumpang tindih dengan tugas baru yang sudah menggerakkan bot),
// dan penyelesaian terlambat tugas lama bisa menimpa status tugas baru.
//
// Aturan inti di sini:
// - Paling banyak SATU tugas berjalan pada satu waktu. Tidak pernah overlap,
//   termasuk setelah wind-down timeout: tugas baru TIDAK dimulai selama
//   tugas lama belum benar-benar selesai, seberapa lama pun itu.
// - Setiap tugas punya AbortController sendiri. Menghentikan tugas berarti
//   abort signal-nya, lalu MENUNGGU fn-nya benar-benar settle (wind-down),
//   bukan sekadar menandai batal.
// - Bila tugas lama tidak settle dalam windDownMs, ia dilaporkan stuck
//   (event 'stuck', onHalt fase 'stuck', snapshot state 'stuck') dan pihak
//   yang menunggu ditolak dengan TaskStuckError, tetapi tugas pengganti
//   tetap tidak dimulai. Tugas lama tetap tercatat sebagai current sampai
//   fn-nya settle; penyelesaian terlambatnya tidak menimpa current/status
//   tugas lain dan tidak mengubah outcome-nya dari 'aborted'.
// - Mode run() eksplisit:
//     'replace' (default): batalkan tugas berjalan + semua yang antre/
//       pending, tunggu wind-down, lalu mulai tugas ini. Bila stuck,
//       promise run() menolak TaskStuckError dan tugas ini tidak pernah
//       dimulai (panggil run() lagi bila masih diinginkan).
//     'queue': antre FIFO di belakang tugas berjalan/pending; mulai
//       otomatis saat gilirannya. Tugas antre yang dibatalkan replace/stop
//       menolak dengan AbortError dan tidak pernah dimulai.
//     'reject': bila ada tugas berjalan/pending/antre, langsung menolak
//       TaskBusyError tanpa memanggil fn.
// - stop(reason): kosongkan antrean + pending (menolak AbortError), abort
//   tugas berjalan, tunggu wind-down. Mengembalikan { stopped, stuck, ... }
//   dan tidak menolak hanya karena stuck. stop() bukan latch shutdown:
//   run() sesudahnya tetap boleh, tetapi tetap menunggu tugas stuck lama
//   benar-benar selesai sebelum mulai.
// - Promise run() menolak AbortError bila tugas dibatalkan sebelum fn
//   settle, walaupun fn akhirnya return nilai (nilai terlambat itu
//   dibuang). Error non-abort dari fn diteruskan apa adanya. Promise yang
//   dikembalikan sudah dipasangi handler internal, jadi pemanggil
//   fire-and-forget tidak memicu unhandled rejection; pemanggil yang
//   await/catch tetap melihat penolakannya.
//
// Callback:
// - onEvent(event): { type, at, task, reason?, error? } dengan type salah
//   satu 'queued' | 'pending' | 'started' | 'stopping' | 'cancelled' |
//   'completed' | 'failed' | 'aborted' | 'stuck' | 'rejected'.
//   task adalah snapshot serializable, bukan record internal.
// - onHalt(info): { phase: 'abort' | 'stuck', reason, task }. Dipanggil
//   sinkron saat abort diminta dan sekali lagi per penunggu yang timeout,
//   supaya bot bisa menghentikan gerakan fisik (pathfinder goal, control
//   states) tanpa menunggu fn kooperatif berhenti sendiri.
// Callback yang throw tidak mengganggu antrean. Callback tidak boleh
// memanggil run()/stop() secara sinkron atau await antrean ini
// (deadlock/reentrancy); jadwalkan pekerjaan lanjutan di luar callback.
//
// ctx yang diterima fn:
//   { id, name, generation, signal, shouldStop(), throwIfStopped(),
//     heartbeat(detail?), step(name, detail?) }
// id naik per panggilan run() yang diterima antrean; generation naik per
// tugas yang benar-benar mulai. heartbeat/step memperbarui snapshot hanya
// selama tugas itu masih current dan belum settle; panggilan terlambat
// dari tugas lama diabaikan dan mengembalikan false.

const DEFAULT_WIND_DOWN_MS = 5000;
const MODES = new Set(['replace', 'queue', 'reject']);

function createAbortError(reason, task) {
  const message = reason ? `Tugas dibatalkan: ${reason}` : 'Tugas dibatalkan';
  const error = new Error(message);
  error.name = 'AbortError';
  error.code = 'TASK_ABORTED';
  error.reason = reason || null;
  if (task) {
    error.taskId = task.id;
    error.taskName = task.name;
  }
  return error;
}

function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'TASK_ABORTED');
}

class TaskBusyError extends Error {
  constructor(current) {
    super(current ? `Tugas lain masih berjalan: ${current.name}` : 'Tugas lain masih berjalan');
    this.name = 'TaskBusyError';
    this.code = 'TASK_BUSY';
    this.current = current || null;
  }
}

class TaskStuckError extends Error {
  constructor(current, windDownMs, waitingFor) {
    super(
      `Tugas ${current ? current.name : '?'} tidak berhenti dalam ${windDownMs}ms`
      + (waitingFor ? `; ${waitingFor} tidak dimulai` : ''),
    );
    this.name = 'TaskStuckError';
    this.code = 'TASK_STUCK';
    this.current = current || null;
    this.windDownMs = windDownMs;
    this.waitingFor = waitingFor || null;
  }
}

function validateWindDownMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value === Infinity) return Infinity;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError('windDownMs harus angka >= 0 atau Infinity');
  }
  return value;
}

// Detail heartbeat/step masuk snapshot status yang ditulis ke JSON, jadi
// simpan hanya salinan yang aman diserialkan.
function sanitizeDetail(detail) {
  if (detail === undefined) return undefined;
  if (detail === null || typeof detail === 'string'
    || typeof detail === 'number' || typeof detail === 'boolean') {
    return detail;
  }
  try {
    return JSON.parse(JSON.stringify(detail));
  } catch {
    return String(detail);
  }
}

function iso(ms) {
  return ms === null || ms === undefined ? null : new Date(ms).toISOString();
}

class TaskQueue {
  constructor(options = {}) {
    const { windDownMs, onEvent, onHalt } = options || {};
    this.windDownMs = validateWindDownMs(windDownMs, DEFAULT_WIND_DOWN_MS);
    this._onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._onHalt = typeof onHalt === 'function' ? onHalt : null;

    this._current = null; // record yang fn-nya sedang berjalan
    this._pending = null; // record replace yang menunggu wind-down current
    this._queue = []; // record mode queue, FIFO
    this._lastTask = null; // snapshot tugas terakhir yang benar-benar jalan
    this._nextId = 0;
    this._generation = 0;
  }

  // Snapshot tugas berjalan, atau null bila idle.
  get current() {
    return this._current ? this._snapshotOf(this._current) : null;
  }

  // Snapshot tugas yang menunggu mulai: pending replace di kepala,
  // diikuti antrean FIFO.
  get queued() {
    const waiting = this._pending ? [this._pending, ...this._queue] : [...this._queue];
    return waiting.map((record) => this._snapshotOf(record));
  }

  get busy() {
    return Boolean(this._current || this._pending || this._queue.length);
  }

  snapshot() {
    const current = this.current;
    return {
      state: !current ? 'idle' : (current.stuck ? 'stuck' : current.state),
      busy: this.busy,
      generation: this._generation,
      windDownMs: this.windDownMs === Infinity ? null : this.windDownMs,
      current,
      queued: this.queued,
      lastTask: this._lastTask ? { ...this._lastTask } : null,
    };
  }

  // Jalankan fn sebagai tugas. Mengembalikan promise hasil fn; promise itu
  // juga membawa id/name (generation baru diketahui saat tugas mulai,
  // lihat ctx/snapshot).
  run(name, fn, options = {}) {
    if (typeof name !== 'string' || !name.trim()) {
      throw new TypeError('name tugas harus string tidak kosong');
    }
    if (typeof fn !== 'function') {
      throw new TypeError('fn tugas harus function');
    }
    const opts = options || {};
    const mode = opts.mode === undefined ? 'replace' : opts.mode;
    if (!MODES.has(mode)) {
      throw new TypeError(`mode tidak dikenal: ${mode} (pilih replace, queue, atau reject)`);
    }
    const windDownMs = validateWindDownMs(opts.windDownMs, this.windDownMs);

    if (mode === 'reject' && this.busy) {
      const error = new TaskBusyError(this.current);
      this._emit('rejected', null, { reason: opts.reason || null, error, name });
      const rejected = Promise.reject(error);
      rejected.catch(() => {});
      return rejected;
    }

    const record = this._createRecord(name.trim(), fn, opts);

    if (!this._current && !this._pending && this._queue.length === 0) {
      this._start(record);
      return record.promise;
    }

    if (mode === 'queue') {
      this._queue.push(record);
      this._emit('queued', record);
      return record.promise;
    }

    // mode replace: tugas ini menggantikan semua yang berjalan/antre.
    const reason = opts.reason || `digantikan ${record.name}`;
    this._cancelWaiting(reason);
    this._pending = record;
    record.state = 'pending';
    this._emit('pending', record, { reason });
    this._abortCurrent(reason);
    this._waitForWindDown(this._current, windDownMs, record.name).then((stopped) => {
      if (stopped) return; // _pump() saat current settle sudah memulai record
      // Stuck: record tidak boleh dimulai nanti saat tugas lama akhirnya
      // settle. Lepaskan dari pending dan tolak penunggunya sekarang.
      if (this._pending === record) this._pending = null;
      if (!record.settled) {
        record.settled = true;
        record.state = 'rejected';
        record.endedAt = Date.now();
        record.reject(new TaskStuckError(this.current, windDownMs, record.name));
      }
    });
    return record.promise;
  }

  // Kosongkan antrean, abort tugas berjalan, tunggu wind-down.
  // Selalu resolve: { stopped, stuck, reason, cancelled, current }.
  async stop(reason = 'stop', options = {}) {
    const opts = options || {};
    const windDownMs = validateWindDownMs(opts.windDownMs, this.windDownMs);
    const cancelled = this._cancelWaiting(reason);
    const current = this._current;
    if (!current) {
      return { stopped: true, stuck: false, reason, cancelled, current: null };
    }
    this._abortCurrent(reason);
    const stopped = await this._waitForWindDown(current, windDownMs, null);
    return {
      stopped,
      stuck: !stopped,
      reason,
      cancelled,
      // Tugas baru yang antre selama wind-down boleh langsung mulai saat
      // tugas lama settle; current di hasil stop hanya untuk kasus stuck.
      current: stopped ? null : this.current,
    };
  }

  _createRecord(name, fn, opts) {
    const record = {
      id: ++this._nextId,
      generation: null,
      name,
      fn,
      meta: sanitizeDetail(opts.meta),
      controller: new AbortController(),
      state: 'queued',
      queuedAt: Date.now(),
      startedAt: null,
      endedAt: null,
      lastHeartbeatAt: null,
      step: null,
      detail: undefined,
      abortReason: null,
      stuck: false,
      settled: false,
      resolve: null,
      reject: null,
      promise: null,
      donePromise: null,
    };
    record.promise = new Promise((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });
    // Fire-and-forget tidak boleh crash proses; awaiter tetap melihat
    // penolakan yang sama.
    record.promise.catch(() => {});
    record.promise.id = record.id;
    record.promise.name = record.name;
    return record;
  }

  _snapshotOf(record) {
    const now = Date.now();
    const snapshot = {
      id: record.id,
      name: record.name,
      generation: record.generation,
      state: record.state,
      queuedAt: iso(record.queuedAt),
      startedAt: iso(record.startedAt),
      endedAt: iso(record.endedAt),
      elapsedMs: record.startedAt === null
        ? null
        : (record.endedAt === null ? now : record.endedAt) - record.startedAt,
      waitMs: record.startedAt === null ? now - record.queuedAt : record.startedAt - record.queuedAt,
      lastHeartbeatAt: iso(record.lastHeartbeatAt),
      heartbeatAgeMs: record.lastHeartbeatAt === null ? null : now - record.lastHeartbeatAt,
      step: record.step,
      abortReason: record.abortReason,
      stuck: record.stuck,
    };
    if (record.detail !== undefined) snapshot.detail = sanitizeDetail(record.detail);
    if (record.meta !== undefined) snapshot.meta = sanitizeDetail(record.meta);
    return snapshot;
  }

  _emit(type, record, extra = {}) {
    if (!this._onEvent) return;
    try {
      this._onEvent({
        type,
        at: new Date().toISOString(),
        task: record ? this._snapshotOf(record) : null,
        ...(extra.name ? { name: extra.name } : {}),
        reason: extra.reason !== undefined ? extra.reason : (record ? record.abortReason : null),
        ...(extra.error ? {
          error: {
            name: extra.error.name || 'Error',
            message: extra.error.message || String(extra.error),
            code: extra.error.code || null,
          },
        } : {}),
      });
    } catch { /* callback tidak boleh mengganggu antrean */ }
  }

  _halt(phase, reason, record) {
    if (!this._onHalt) return;
    try {
      this._onHalt({ phase, reason, task: record ? this._snapshotOf(record) : null });
    } catch { /* callback tidak boleh mengganggu antrean */ }
  }

  _abortCurrent(reason) {
    const record = this._current;
    if (!record || record.controller.signal.aborted) return false;
    record.abortReason = reason || 'stop';
    record.state = 'stopping';
    record.controller.abort(createAbortError(record.abortReason, record));
    this._emit('stopping', record, { reason: record.abortReason });
    this._halt('abort', record.abortReason, record);
    return true;
  }

  // Batalkan pending + antrean. Mengembalikan jumlah yang dibatalkan.
  _cancelWaiting(reason) {
    const waiting = [];
    if (this._pending) waiting.push(this._pending);
    waiting.push(...this._queue);
    this._pending = null;
    this._queue = [];
    for (const record of waiting) {
      if (record.settled) continue;
      record.settled = true;
      record.state = 'cancelled';
      record.abortReason = reason || 'stop';
      record.endedAt = Date.now();
      if (!record.controller.signal.aborted) {
        record.controller.abort(createAbortError(record.abortReason, record));
      }
      this._emit('cancelled', record, { reason: record.abortReason });
      record.reject(createAbortError(record.abortReason, record));
    }
    return waiting.length;
  }

  // Tunggu record settle paling lama windDownMs. Resolve true bila settle
  // tepat waktu; false (dan laporan stuck) bila timeout. Tidak pernah
  // memaksa tugas berikutnya mulai.
  _waitForWindDown(record, windDownMs, waitingFor) {
    if (!record || record.settled) return Promise.resolve(true);
    if (windDownMs === Infinity) return record.donePromise.then(() => true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        record.stuck = true;
        const reason = record.abortReason || 'stop';
        this._emit('stuck', record, { reason });
        this._halt('stuck', reason, record);
        resolve(false);
      }, windDownMs);
      record.donePromise.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  _start(record) {
    record.generation = ++this._generation;
    record.state = 'running';
    record.startedAt = Date.now();
    record.lastHeartbeatAt = record.startedAt;
    this._current = record;
    // donePromise harus sudah ada sebelum fn/callback berjalan: fn yang
    // sinkron memanggil stop()/run(replace) langsung menunggu promise ini.
    record.donePromise = new Promise((resolve) => { record._doneResolve = resolve; });
    this._emit('started', record);

    const ctx = {
      id: record.id,
      name: record.name,
      generation: record.generation,
      signal: record.controller.signal,
      shouldStop: () => record.controller.signal.aborted,
      throwIfStopped: () => {
        if (record.controller.signal.aborted) throw record.controller.signal.reason;
      },
      heartbeat: (detail) => this._heartbeat(record, undefined, detail),
      step: (step, detail) => this._heartbeat(record, step, detail),
    };

    (async () => {
      let result;
      let error = null;
      try {
        result = await record.fn(ctx);
      } catch (caught) {
        error = caught;
      }
      this._settle(record, result, error);
      record._doneResolve();
    })().catch(() => {});
  }

  _heartbeat(record, step, detail) {
    // Heartbeat/step terlambat dari tugas lama tidak boleh menimpa
    // status tugas yang sekarang berjalan.
    if (this._current !== record || record.settled) return false;
    if (step !== undefined) record.step = step === null ? null : String(step);
    if (detail !== undefined) record.detail = sanitizeDetail(detail);
    record.lastHeartbeatAt = Date.now();
    return true;
  }

  _settle(record, result, error) {
    record.settled = true;
    record.endedAt = Date.now();
    const aborted = record.controller.signal.aborted;

    let outcome;
    if (error && !(aborted && isAbortError(error))) outcome = 'failed';
    else if (aborted || isAbortError(error)) outcome = 'aborted';
    else outcome = 'completed';
    record.state = outcome;

    // Hanya tugas yang masih current yang boleh mengubah current/lastTask.
    // (Dengan aturan satu-aktif record ini selalu current saat settle;
    // penjagaan ini membuat penyelesaian terlambat tidak akan pernah
    // menimpa tugas lain bila invariant itu berubah.)
    const wasCurrent = this._current === record;
    if (wasCurrent) {
      this._current = null;
      this._lastTask = {
        ...this._snapshotOf(record),
        outcome,
        durationMs: record.endedAt - record.startedAt,
        error: error && outcome === 'failed'
          ? { name: error.name || 'Error', message: error.message || String(error), code: error.code || null }
          : null,
      };
    }

    this._emit(outcome, record, error ? { error } : {});

    if (outcome === 'completed') record.resolve(result);
    else if (outcome === 'failed') record.reject(error);
    else record.reject(isAbortError(error) ? error : record.controller.signal.reason);

    if (wasCurrent) this._pump();
  }

  _pump() {
    if (this._current) return;
    let next = null;
    if (this._pending && !this._pending.settled) {
      next = this._pending;
      this._pending = null;
    } else {
      this._pending = null;
      while (this._queue.length && this._queue[0].settled) this._queue.shift();
      next = this._queue.shift() || null;
    }
    if (next) this._start(next);
  }
}

module.exports = {
  TaskQueue,
  TaskBusyError,
  TaskStuckError,
  createAbortError,
  isAbortError,
  DEFAULT_WIND_DOWN_MS,
};

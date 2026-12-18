// A one-at-a-time job queue for the web interface. Recording takes over the game and rendering
// takes every core, so jobs never run side by side: each waits for the one before it.
import { EventEmitter } from 'node:events';

const MAX_LOG_LINES = 4000;
const KEEP_FINISHED = 60;

/**
 * Hides secrets in anything sent to the browser: the values of the given strings (API key,
 * auth code, bot password…), wherever they turn up in a log line or an error.
 */
export function redactor(secrets) {
  const values = [...new Set(secrets.filter((s) => typeof s === 'string' && s.length >= 4))].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = String(text);
    for (const v of values) out = out.split(v).join('‹hidden›');
    return out;
  };
}

export class JobQueue extends EventEmitter {
  /**
   * @param runners {type: async (job, {log, logError}) => result}
   * @param opts.redact (text) => text, applied to every log line and error
   * @param opts.onIdle called when the queue runs dry (e.g. to let go of the game)
   */
  constructor(runners, { redact = (t) => t, onIdle } = {}) {
    super();
    this.runners = runners;
    this.redact = redact;
    this.onIdle = onIdle;
    this.jobs = [];
    this.nextId = 1;
    this.running = null;
  }

  /** Jobs without their logs, oldest first. */
  list() {
    return this.jobs.map((j) => this.view(j));
  }

  get(id) {
    return this.jobs.find((j) => j.id === Number(id)) ?? null;
  }

  view(job, { withLog = false } = {}) {
    const { log, ...rest } = job;
    return withLog ? { ...rest, log } : { ...rest, logLines: log.length };
  }

  /** Is a job for this match queued or running? (The interface won't delete under it.) */
  busyWith(matchId) {
    return this.jobs.some((j) => (j.status === 'queued' || j.status === 'running') && j.matchIds?.includes(matchId));
  }

  add(type, params = {}, { label, matchIds = [] } = {}) {
    if (!this.runners[type]) throw Object.assign(new Error(`Unknown job type "${type}"`), { status: 400 });
    const job = {
      id: this.nextId++,
      type,
      label: label ?? type,
      params,
      matchIds,
      status: 'queued',
      createdAt: new Date().toISOString(),
      startedAt: null,
      endedAt: null,
      error: null,
      result: null,
      log: [],
    };
    this.jobs.push(job);
    this.#trim();
    this.emit('job', this.view(job));
    queueMicrotask(() => this.#next());
    return job;
  }

  /** Takes a queued job off the queue. A running job can't be stopped part way. */
  cancel(id) {
    const job = this.get(id);
    if (!job) throw Object.assign(new Error(`No job ${id}`), { status: 404 });
    if (job.status !== 'queued') throw Object.assign(new Error(`Job ${id} is ${job.status}: only queued jobs can be cancelled.`), { status: 409 });
    job.status = 'cancelled';
    job.endedAt = new Date().toISOString();
    this.emit('job', this.view(job));
    return job;
  }

  /** Forgets finished jobs (done, failed, cancelled). */
  clearFinished() {
    this.jobs = this.jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    this.emit('cleared');
  }

  /** Resolves when nothing is queued or running (for tests). */
  idle() {
    if (!this.running && !this.jobs.some((j) => j.status === 'queued')) return Promise.resolve();
    return new Promise((resolve) => this.once('idle', resolve));
  }

  #line(job, stream, text) {
    for (const raw of this.redact(text).split(/\r?\n/)) {
      if (!raw && stream === 'out') continue;
      const line = { t: Date.now(), stream, text: raw };
      job.log.push(line);
      if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
      this.emit('log', { jobId: job.id, ...line });
    }
  }

  async #next() {
    if (this.running) return;
    const job = this.jobs.find((j) => j.status === 'queued');
    if (!job) {
      try {
        await this.onIdle?.();
      } finally {
        this.emit('idle');
      }
      return;
    }
    this.running = job;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    this.emit('job', this.view(job));
    const log = (...args) => this.#line(job, 'out', args.join(' '));
    const logError = (...args) => this.#line(job, 'err', args.join(' '));
    try {
      job.result = (await this.runners[job.type](job, { log, logError })) ?? null;
      job.status = 'done';
    } catch (err) {
      job.status = 'failed';
      job.error = this.redact(err?.message ?? String(err));
      this.#line(job, 'err', `error: ${job.error}`);
    }
    job.endedAt = new Date().toISOString();
    this.running = null;
    this.emit('job', this.view(job));
    this.emit('finished', this.view(job));
    queueMicrotask(() => this.#next());
  }

  #trim() {
    const finished = this.jobs.filter((j) => !['queued', 'running'].includes(j.status));
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED)));
    if (drop.size) this.jobs = this.jobs.filter((j) => !drop.has(j));
  }
}

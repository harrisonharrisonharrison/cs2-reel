// The web page's job queue. Each job is one cs2-reel command in a process of its own, one at a
// time (there's one CS2, and one GPU), so a crash or a cancelled job never takes the page down.
import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));
const MAX_LINES = 3000;
const KEEP_FINISHED = 50;
// recording has to quit CS2 (up to record.quitTimeoutSeconds) before it can stop
const GRACE_MS = { game: 120_000, other: 10_000 };

export class Jobs extends EventEmitter {
  /** @param redact takes a log line and returns it without secrets */
  constructor({ cli = CLI, redact = (s) => s, env = {} } = {}) {
    super();
    this.cli = cli;
    this.redact = redact;
    this.env = env;
    this.jobs = [];
    this.nextId = 1;
    this.current = null;
    this.closing = false;
  }

  list() {
    return this.jobs.map(publicJob);
  }

  get(id) {
    return this.jobs.find((j) => j.id === Number(id));
  }

  /** Jobs that are waiting or running and work on this match (a frag movie or a poll may use any). */
  using(matchId) {
    return this.jobs.filter((j) => isActive(j) && (j.matchId === matchId || (!j.matchId && ['movie', 'poll', 'fetch'].includes(j.kind) && j.status === 'running')));
  }

  add({ title, args, kind, matchId = null, file = null }) {
    // the same job twice is a double click, except building again with marks changed since it started
    const again = ['reel', 'movie'].includes(kind) ? ['queued'] : ['queued', 'running'];
    const same = this.jobs.find((j) => again.includes(j.status) && !j.cancelling && JSON.stringify(j.args) === JSON.stringify(args));
    if (same) return publicJob(same);
    const job = { id: this.nextId++, title, args, kind, matchId, file, status: 'queued', createdAt: Date.now(), startedAt: null, endedAt: null, prompt: null, progress: null, error: null, lines: [], seq: 0 };
    this.jobs.push(job);
    const finished = this.jobs.filter((j) => !isActive(j));
    for (const old of finished.slice(0, Math.max(0, finished.length - KEEP_FINISHED))) this.jobs.splice(this.jobs.indexOf(old), 1);
    this.#changed(job);
    queueMicrotask(() => this.#next());
    return publicJob(job);
  }

  cancel(id) {
    const job = this.get(id);
    if (!job || !isActive(job)) return false;
    if (job.status === 'queued') {
      this.#finish(job, 'cancelled');
      return true;
    }
    if (job.cancelling) return true;
    job.cancelling = true;
    job.prompt = null;
    this.#line(job, 'cancelling…');
    this.#changed(job);
    const game = ['record', 'render', 'poll'].includes(job.kind);
    if (job.child.connected) job.child.send('cancel', () => {});
    job.killTimer = setTimeout(() => job.child.kill('SIGKILL'), game ? GRACE_MS.game : GRACE_MS.other);
    return true;
  }

  /** Answers a job's question (the bot's Steam Guard code). Never logged. */
  answer(id, text) {
    const job = this.get(id);
    if (!job?.prompt || !job.child) return false;
    job.child.stdin.write(`${text.replace(/[\r\n]/g, '')}\n`);
    job.prompt = null;
    this.#changed(job);
    return true;
  }

  clearFinished() {
    this.jobs = this.jobs.filter(isActive);
    this.emit('reset');
  }

  /** Cancels everything and waits for the running job to clean up. */
  async close() {
    this.closing = true;
    for (const j of this.jobs) if (j.status === 'queued') this.#finish(j, 'cancelled');
    const job = this.current;
    if (!job) return;
    const done = new Promise((r) => job.child.once('close', r));
    this.cancel(job.id);
    await done;
  }

  #next() {
    if (this.current || this.closing) return;
    const job = this.jobs.find((j) => j.status === 'queued');
    if (!job) return;
    this.current = job;
    job.status = 'running';
    job.startedAt = Date.now();
    const child = fork(this.cli, job.args, { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], env: { ...process.env, ...this.env }, windowsHide: true, execArgv: [] });
    job.child = child;
    child.stdin.on('error', () => {}); // it may exit before reading an answer
    this.#read(job, child.stdout, false);
    this.#read(job, child.stderr, true);
    child.on('error', (err) => this.#line(job, `could not start: ${err.message}`, true));
    child.on('close', (code) => {
      clearTimeout(job.killTimer);
      const failed = [...job.lines].reverse().find((l) => l.err)?.text ?? `stopped with code ${code}`;
      this.current = null;
      this.#finish(job, job.cancelling ? 'cancelled' : code === 0 ? 'done' : 'failed', code === 0 || job.cancelling ? null : failed);
      this.#next();
    });
    this.#changed(job);
  }

  #read(job, stream, err) {
    const decoder = new StringDecoder('utf8');
    let rest = '';
    stream.on('data', (d) => {
      const parts = (rest + decoder.write(d)).split(/\r?\n/);
      rest = parts.pop();
      for (const line of parts) this.#line(job, line, err);
      if (!err && /Steam Guard code.*: $/.test(rest)) {
        job.prompt = rest.trim();
        rest = '';
        this.#line(job, job.prompt);
        this.#changed(job);
      }
    });
    stream.on('end', () => rest && this.#line(job, rest, err));
  }

  #line(job, raw, err = false) {
    const text = this.redact(raw);
    const line = { seq: ++job.seq, text, ...(err ? { err } : {}) };
    job.lines.push(line);
    if (job.lines.length > MAX_LINES) job.lines.shift();
    this.emit('line', { job: job.id, ...line });
    const part = /(?:clip|part) (\d+)\/(\d+)/.exec(text);
    if (part) {
      const left = /about (\S+) left/.exec(text)?.[1] ?? null;
      const progress = { n: Number(part[1]), of: Number(part[2]), left: left ?? job.progress?.left ?? null };
      if (JSON.stringify(progress) !== JSON.stringify(job.progress)) {
        job.progress = progress;
        this.#changed(job);
      }
    }
  }

  #finish(job, status, error = null) {
    Object.assign(job, { status, error, endedAt: Date.now(), prompt: null, child: null });
    this.#changed(job);
    this.emit('finished', publicJob(job));
  }

  #changed(job) {
    this.emit('job', publicJob(job));
  }
}

const isActive = (j) => j.status === 'queued' || j.status === 'running';

function publicJob({ id, title, kind, matchId, file, status, createdAt, startedAt, endedAt, prompt, progress, error, cancelling = false }) {
  return { id, title, kind, matchId, file, status, createdAt, startedAt, endedAt, prompt, progress, error, cancelling };
}

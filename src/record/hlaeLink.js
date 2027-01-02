// The cs2-reel side of the websocket that the in-game agent (hlae/cs2reel-agent.js) connects to.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';

export class HlaeLink extends EventEmitter {
  constructor({ port = 31337, host = '127.0.0.1' } = {}) {
    super();
    this.port = port;
    this.host = host;
    this.socket = null;
    this.nextId = 1;
    this.pending = new Map();
    this.cancelled = false;
    this.cleaningUp = false; // after a cancel, only the recorder's clean-up may still talk to the game
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer();
      this.wss = new WebSocketServer({ server: this.server, path: '/cs2reel' });
      this.wss.on('connection', (ws, req) => this.#accept(ws, req));
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        resolve(this);
      });
    });
  }

  #accept(ws, req) {
    if (!new URL(req.url, 'ws://x').searchParams.has('hlae')) return ws.close();
    if (this.socket) this.socket.close(); // the newest game connection wins
    this.socket = ws;

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.event) return this.emit(msg.event, msg);
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(`game: ${msg.error}`));
      else waiter.resolve(msg);
    });
    ws.on('close', () => {
      if (this.socket !== ws) return;
      this.socket = null;
      for (const w of this.pending.values()) {
        clearTimeout(w.timer);
        w.reject(new Error('CS2 disconnected (did the game close or crash?)'));
      }
      this.pending.clear();
      this.emit('disconnected');
    });
    this.emit('connected');
  }

  /** Stops waiting for the game: everything pending fails, and so does anything asked later. */
  cancel() {
    this.cancelled = true;
    for (const w of this.pending.values()) {
      clearTimeout(w.timer);
      w.reject(new Error('cancelled'));
    }
    this.pending.clear();
    this.emit('cancelled');
  }

  get connected() {
    return this.socket !== null;
  }

  waitForConnection(timeoutMs) {
    if (this.connected) return Promise.resolve();
    return this.waitForEvent('connected', timeoutMs, 'CS2 with the cs2-reel agent did not connect in time.');
  }

  waitForEvent(event, timeoutMs, message = `Timed out waiting for ${event} from the game.`) {
    if (this.cancelled && !this.cleaningUp) return Promise.reject(new Error('cancelled'));
    return new Promise((resolve, reject) => {
      const done = (settle, value) => {
        clearTimeout(timer);
        this.off(event, onEvent);
        this.off('disconnected', onGone);
        this.off('cancelled', onCancelled);
        settle(value);
      };
      const onEvent = (msg) => done(resolve, msg);
      const onGone = () => done(reject, new Error('CS2 disconnected (did the game close or crash?)'));
      const onCancelled = () => done(reject, new Error('cancelled'));
      const timer = setTimeout(() => done(reject, new Error(message)), timeoutMs);
      this.once(event, onEvent);
      if (event !== 'connected') this.once('disconnected', onGone);
      this.once('cancelled', onCancelled);
    });
  }

  request(op, args = {}, timeoutMs = 15_000) {
    if (this.cancelled && !this.cleaningUp) return Promise.reject(new Error('cancelled'));
    if (!this.connected) return Promise.reject(new Error('CS2 is not connected.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The game did not answer "${op}" in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, op, ...args }));
    });
  }

  exec(cmd) {
    return this.request('exec', { cmd });
  }

  status() {
    return this.request('status');
  }

  /** Resolves once the demo reaches `tick` and `cmds` have run, with the tick they ran on. */
  at(tick, cmds, timeoutMs) {
    return this.request('at', { tick, cmds }, timeoutMs);
  }

  lock(steamId) {
    return this.request('lock', { steamId });
  }

  close() {
    this.emit('cancelled'); // nothing will answer any more: a wait left over would keep the process running
    this.socket?.close();
    this.wss?.close();
    return new Promise((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

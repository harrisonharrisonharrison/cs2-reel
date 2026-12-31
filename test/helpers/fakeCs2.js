// A stand-in for CS2 + HLAE: runs the real hlae/cs2reel-agent.js in a vm with a fake `mirv`
// global. The demo advances while unpaused, console commands change its state, and
// "mirv_streams record start/end" writes a take folder the way HLAE does (screen/video.mp4 + audio.wav),
// and "mirv_agr2 start/stop" an .agr2 file the way the AGR2 fork does (agr2: false is plain HLAE).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import WebSocket from 'ws';

class EventSource {
  constructor() {
    this.listeners = new Map();
  }
  on(name, cb) {
    this.listeners.set(name, cb);
  }
  off(name) {
    this.listeners.delete(name);
  }
  fire(e) {
    let result;
    for (const cb of [...this.listeners.values()]) result = cb(e) ?? result;
    return result;
  }
}

export class FakeCs2 {
  constructor({ players, ticksPerFrame = 4, maxTick = 100_000, csgoDir, agr2 = true }) {
    this.agr2 = agr2;
    this.agr2Fps = 60;
    this.agr2Recording = null;
    this.agr2Files = [];
    this.players = players; // [{index, steamId}]
    this.ticksPerFrame = ticksPerFrame;
    this.maxTick = maxTick;
    this.csgoDir = csgoDir;
    this.demo = null;
    this.tick = 0;
    this.paused = false;
    this.observed = null;
    this.commands = [];
    this.recordName = null;
    this.takeNumber = 0;
    this.recording = null;
    this.specMode = 2;
    this.views = []; // {tick, view, mode}: what cViewRenderSetupView returned each frame (null = the game's own)
    this.events = {
      clientFrameStageNotify: new EventSource(),
      cViewRenderSetupView: new EventSource(),
      recordStart: new EventSource(),
      recordEnd: new EventSource(),
    };
    this.sockets = [];
  }

  exec(cmd) {
    this.commands.push(cmd);
    (this.commandTicks ??= []).push(this.tick);
    const [name, ...rest] = cmd.match(/"[^"]*"|\S+/g);
    const arg = rest.join(' ');
    switch (name) {
      case 'playdemo': {
        const file = path.join(this.csgoDir, `${arg}.dem`);
        if (!fs.existsSync(file)) throw new Error(`fake cs2: no demo ${file}`);
        this.demo = file;
        this.playedDemos = [...(this.playedDemos ?? []), file];
        this.tick = 0;
        this.paused = false;
        this.loadingFrames = 20;
        break;
      }
      case 'disconnect':
        this.demo = null;
        break;
      case 'quit':
        // like the game: gone a moment later, usually before it can answer
        this.quits = (this.quits ?? 0) + 1;
        setTimeout(() => this.stop(), 5);
        break;
      case 'demo_pause':
        this.paused = true;
        break;
      case 'demo_resume':
        this.paused = false;
        break;
      case 'demo_gototick':
        this.tick = Number(rest[0]);
        break;
      case 'spec_player':
        this.observed = Number(rest[0]);
        break;
      case 'spec_mode':
        // like the game, the new mode shows a couple of frames later
        this.pendingMode = { mode: Number(rest[0]), frames: 2 };
        break;
      case 'mirv_agr2':
        if (!this.agr2) break; // plain HLAE: unknown command
        if (rest[0] === 'fps') this.agr2Fps = Number(rest[1]);
        if (rest[0] === 'start') this.startAgr2(rest[1].replaceAll('"', ''));
        if (rest[0] === 'stop') this.stopAgr2();
        break;
      case 'host_framerate':
        this.hostFramerate = Number(rest[0]);
        break;
      case 'mirv_streams':
        if (rest[0] === 'record' && rest[1] === 'name') this.recordName = rest[2].replaceAll('"', '');
        if (rest[0] === 'record' && rest[1] === 'start') this.startRecording();
        if (rest[0] === 'record' && rest[1] === 'end') this.endRecording();
        break;
    }
  }

  agr2Header(frames, startTick, endTick) {
    const b = Buffer.alloc(32);
    b.write('AGR2', 0, 'latin1');
    b.writeUInt16LE(11, 4);
    b.writeUInt32LE(32, 8);
    b.writeFloatLE(frames ? this.agr2Fps : 0, 12);
    b.writeUInt32LE(frames, 16);
    b.writeInt32LE(startTick, 20);
    b.writeInt32LE(endTick, 24);
    b.writeFloatLE(64, 28);
    return b;
  }

  startAgr2(file) {
    this.stopAgr2();
    fs.writeFileSync(file, this.agr2Header(0, this.tick, -1)); // like fopen in Start(): fails if the folder is missing
    this.agr2Recording = { file, startTick: this.tick };
  }

  stopAgr2() {
    if (!this.agr2Recording) return;
    const { file, startTick } = this.agr2Recording;
    const frames = Math.round(((this.tick - startTick) / 64) * this.agr2Fps);
    fs.writeFileSync(file, Buffer.concat([this.agr2Header(frames, startTick, this.tick), Buffer.alloc(frames * 28)]));
    this.agr2Files.push({ file, startTick, endTick: this.tick, frames });
    this.agr2Recording = null;
  }

  startRecording() {
    const takeFolder = path.join(this.recordName, `take${String(this.takeNumber++).padStart(4, '0')}`);
    fs.mkdirSync(path.join(takeFolder, 'screen'), { recursive: true });
    this.recording = { takeFolder, startTick: this.tick };
    this.events.recordStart.fire({ takeFolder });
  }

  endRecording() {
    const { takeFolder, startTick } = this.recording;
    const seconds = Math.max(0.5, (this.tick - startTick) / 64).toFixed(3);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `testsrc=s=320x180:r=30:d=${seconds}`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(takeFolder, 'screen', 'video.mp4')]);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`, path.join(takeFolder, 'audio.wav')]);
    this.recording = null;
    this.events.recordEnd.fire({});
  }

  entity(index) {
    const player = this.players.find((p) => p.index === index);
    if (player) {
      return {
        isPlayerController: () => true,
        getSteamId: () => BigInt(player.steamId),
        getPlayerControllerHandle: () => index,
        getPlayerPawnHandle: () => 2000 + index,
      };
    }
    const pawnOf = this.players.find((p) => p.index === index - 2000);
    if (pawnOf) {
      // the players walk along x, one unit a tick, looking along +y
      return {
        getPlayerControllerHandle: () => pawnOf.index,
        getRenderEyeOrigin: () => [this.tick, pawnOf.index * 100, 64],
        getRenderEyeAngles: () => [0, 90, 0],
      };
    }
    if (index === 1000) {
      // the local spectator's pawn
      return { getObserverTargetHandle: () => (this.observed === null ? 0 : 2000 + this.observed), getObserverMode: () => this.specMode };
    }
    return null;
  }

  mirv() {
    const game = this;
    return {
      events: this.events,
      exec: (cmd) => game.exec(cmd),
      message: () => {},
      warning: () => {},
      run_jobs: () => {},
      run_jobs_async: () => {},
      getDemoTick: () => (game.demo && !game.loadingFrames ? game.tick : undefined),
      getDemoTime: () => (game.demo && !game.loadingFrames ? game.tick / 64 : undefined),
      isPlayingDemo: () => Boolean(game.demo),
      isDemoPaused: () => game.paused,
      getDemoFilePath: () => game.demo,
      getHandleEntryIndex: (h) => h,
      getEntityFromIndex: (i) => game.entity(i),
      getEntityFromSplitScreenPlayer: () => ({ getPlayerPawnHandle: () => 1000 }),
      connect_async: (address) => game.connect(address),
    };
  }

  // Same contract as HLAE's: separate in/out halves, one pending operation each.
  connect(address) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(address);
      this.sockets.push(ws);
      const queue = [];
      let waiting = null;
      let closed = false;
      ws.on('message', (d) => (waiting ? (waiting(d.toString()), (waiting = null)) : queue.push(d.toString())));
      ws.on('close', () => {
        closed = true;
        if (waiting) waiting(null);
      });
      ws.on('error', reject);
      let sendPending = false;
      ws.on('open', () =>
        resolve({
          in: {
            next: () => {
              if (waiting) return Promise.reject(new Error('next() while another next() is pending'));
              if (queue.length) return Promise.resolve(queue.shift());
              if (closed) return Promise.resolve(null);
              return new Promise((r) => (waiting = r));
            },
            drop: () => {},
          },
          out: {
            send: (msg) => {
              if (sendPending) return Promise.reject(new Error('send() while another send() is pending'));
              sendPending = true;
              return new Promise((r) => ws.send(msg, () => ((sendPending = false), r())));
            },
            drop: () => ws.close(),
          },
        }),
      );
    });
  }

  /** "Launches" the game: loads the agent like +mirv_script_load, then +playdemo. */
  start({ agentPath, demoArg }) {
    this.starts = (this.starts ?? 0) + 1;
    this.running = true;
    const context = vm.createContext({ mirv: this.mirv(), globalThis: undefined, console });
    context.globalThis = context;
    vm.runInContext(fs.readFileSync(agentPath, 'utf8'), context);
    if (demoArg) this.exec(`playdemo ${demoArg}`);
    this.timer = setInterval(() => this.frame(), 2);
  }

  frame() {
    if (this.loadingFrames) this.loadingFrames--;
    else if (this.demo && !this.paused) this.tick = Math.min(this.maxTick, this.tick + this.ticksPerFrame);
    if (this.pendingMode && --this.pendingMode.frames <= 0) {
      this.specMode = this.pendingMode.mode;
      this.pendingMode = null;
    }
    this.events.clientFrameStageNotify.fire({ curStage: 0, isBefore: true });
    if (this.demo && !this.loadingFrames) {
      const view = this.events.cViewRenderSetupView.fire({ curTime: this.tick / 64 });
      this.views.push({ tick: this.tick, view: view ?? null, mode: this.specMode });
    }
  }

  stop() {
    clearInterval(this.timer);
    for (const s of this.sockets) s.close();
    // a fresh game next time: no demo loaded, and none of the old agent's handlers
    this.running = false;
    this.demo = null;
    this.sockets = [];
    for (const k of Object.keys(this.events)) this.events[k] = new EventSource();
  }
}

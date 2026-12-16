// cs2-reel agent: runs inside CS2 through HLAE's mirv_script and takes orders from
// cs2-reel over a websocket. cs2-reel writes a copy with the port filled in and loads it
// with mirv_script_load; you don't need to edit or load this file yourself.
//
// Messages in (JSON): {id, op, ...}
//   exec   {cmd}            run a console command
//   status {}               reply {tick, playing, paused, demo, observed}
//   at     {tick, cmds}     run cmds on the first frame the demo reaches tick, reply {tick}
//   lock   {steamId|null}   keep spectating this player (reply {index})
// Events out: {event: 'hello'|'recordStart'|'recordEnd', ...}
{
	const ID = 'cs2-reel-agent';
	const ADDRESS = 'ws://127.0.0.1:__PORT__/cs2reel?hlae=1';
	const g = globalThis;
	if (g[ID] && g[ID].stop) g[ID].stop();

	let wsIn = null;
	let wsOut = null;
	let connecting = false;
	let frame = 0;
	const inbox = [];
	const outbox = [];
	let sending = false;
	let triggers = [];
	let lockSteamId = null;

	function log(msg) {
		mirv.message('[cs2-reel] ' + msg + '\n');
	}

	function drop() {
		try { if (wsIn) wsIn.drop(); } catch (e) {}
		try { if (wsOut) wsOut.drop(); } catch (e) {}
		wsIn = null;
		wsOut = null;
		outbox.length = 0;
	}

	async function pump() {
		if (sending) return;
		sending = true;
		try {
			while (outbox.length && wsOut) await wsOut.send(outbox.shift());
		} catch (e) {
			log('send failed: ' + e);
			drop();
		}
		sending = false;
	}

	function send(obj) {
		if (!wsOut) return;
		outbox.push(JSON.stringify(obj));
		pump();
	}

	async function read(input) {
		try {
			for (;;) {
				const m = await input.next();
				if (m === null) break;
				inbox.push(typeof m === 'string' ? m : String(m.consume()));
			}
		} catch (e) {}
		if (input === wsIn) {
			log('disconnected');
			drop();
		}
	}

	async function connect() {
		if (connecting || wsOut) return;
		connecting = true;
		try {
			const ws = await mirv.connect_async(ADDRESS);
			wsIn = ws.in;
			wsOut = ws.out;
			log('connected to ' + ADDRESS);
			read(wsIn);
			send({ event: 'hello' });
		} catch (e) {
			drop();
		}
		connecting = false;
	}

	function controllerIndexOf(steamId) {
		for (let i = 1; i <= 64; i++) {
			const e = mirv.getEntityFromIndex(i);
			if (e !== null && e.isPlayerController() && String(e.getSteamId()) === steamId) return i;
		}
		return null;
	}

	function observedControllerIndex() {
		const local = mirv.getEntityFromSplitScreenPlayer(0);
		if (local === null) return null;
		const pawn = mirv.getEntityFromIndex(mirv.getHandleEntryIndex(local.getPlayerPawnHandle()));
		if (pawn === null) return null;
		const target = mirv.getEntityFromIndex(mirv.getHandleEntryIndex(pawn.getObserverTargetHandle()));
		if (target === null) return null;
		return mirv.getHandleEntryIndex(target.getPlayerControllerHandle());
	}

	function enforceLock() {
		if (lockSteamId === null) return null;
		const index = controllerIndexOf(lockSteamId);
		if (index !== null && observedControllerIndex() !== index) mirv.exec('spec_player ' + index);
		return index;
	}

	function status() {
		const tick = mirv.getDemoTick();
		return {
			tick: tick === undefined ? null : tick,
			playing: mirv.isPlayingDemo(),
			paused: mirv.isPlayingDemo() ? mirv.isDemoPaused() : false,
			demo: mirv.getDemoFilePath(),
			observed: observedControllerIndex(),
		};
	}

	function handle(raw) {
		let msg;
		try {
			msg = JSON.parse(raw);
		} catch (e) {
			return;
		}
		try {
			switch (msg.op) {
				case 'exec':
					mirv.exec(msg.cmd);
					send({ id: msg.id, ok: true });
					break;
				case 'status':
					send(Object.assign({ id: msg.id }, status()));
					break;
				case 'at':
					triggers.push({ id: msg.id, tick: msg.tick, cmds: msg.cmds || [] });
					break;
				case 'lock':
					lockSteamId = msg.steamId || null;
					send({ id: msg.id, index: enforceLock() });
					break;
				default:
					send({ id: msg.id, error: 'unknown op ' + msg.op });
			}
		} catch (e) {
			send({ id: msg.id, error: String(e) });
		}
	}

	function runTriggers() {
		if (!triggers.length) return;
		const tick = mirv.getDemoTick();
		if (tick === undefined) return;
		const due = triggers.filter((t) => t.tick <= tick);
		if (!due.length) return;
		triggers = triggers.filter((t) => t.tick > tick);
		for (const t of due) {
			for (const cmd of t.cmds) mirv.exec(cmd);
			send({ id: t.id, tick: tick });
		}
	}

	mirv.events.clientFrameStageNotify.on(ID, (e) => {
		// 0 = FRAME_START, once per engine frame (a TypeScript const enum, so not a global at run time)
		if (e.curStage !== 0 || !e.isBefore) return;
		frame++;
		if (!wsOut) {
			if (frame % 64 === 0) connect();
		} else {
			while (inbox.length) handle(inbox.shift());
			if (frame % 8 === 0) enforceLock();
			runTriggers();
		}
		mirv.run_jobs();
		mirv.run_jobs_async();
	});

	mirv.events.recordStart.on(ID, (e) => send({ event: 'recordStart', takeFolder: e.takeFolder }));
	mirv.events.recordEnd.on(ID, () => send({ event: 'recordEnd' }));

	g[ID] = {
		stop: () => {
			mirv.events.clientFrameStageNotify.off(ID);
			mirv.events.recordStart.off(ID);
			mirv.events.recordEnd.off(ID);
			drop();
		},
	};

	log('loaded, connecting to ' + ADDRESS);
	connect();
}

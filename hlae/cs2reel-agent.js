// cs2-reel agent: runs inside CS2 through HLAE's mirv_script and takes orders from
// cs2-reel over a websocket. cs2-reel writes a copy with the port filled in and loads it
// with mirv_script_load; you don't need to edit or load this file yourself.
//
// Messages in (JSON): {id, op, ...}
//   exec   {cmd}            run a console command
//   status {}               reply {tick, playing, paused, demo, observed}
//   at     {tick, cmds}     run cmds on the first frame the demo reaches tick, reply {tick}
//   lock   {steamId|null}   keep spectating this player (reply {index})
//   camera {program|null}    camera moves to play: {steamId, tickRate, freeMode, eyeMode, shots}
//                            shots: [{start, end, blendIn, blendOut, keys: [[tick, x, y, z, pitch, yaw], …]}]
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

	// camera moves
	let program = null;
	let override = null; // {shot} while a shot plays, {handover: frames} while going back to first person
	let tickOffset = null;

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
		if (lockSteamId === null || override !== null) return null;
		const index = controllerIndexOf(lockSteamId);
		if (index !== null && observedControllerIndex() !== index) mirv.exec('spec_player ' + index);
		return index;
	}

	// ---- camera ----
	function smooth(u) {
		u = Math.min(1, Math.max(0, u));
		return u * u * u * (u * (u * 6 - 15) + 10);
	}

	function angleDelta(a, b) {
		return ((((b - a) % 360) + 540) % 360) - 180;
	}

	function mix(a, b, w) {
		return {
			x: a.x + (b.x - a.x) * w,
			y: a.y + (b.y - a.y) * w,
			z: a.z + (b.z - a.z) * w,
			pitch: a.pitch + (b.pitch - a.pitch) * w,
			yaw: a.yaw + angleDelta(a.yaw, b.yaw) * w,
		};
	}

	/** Demo time in ticks with the fraction between ticks, for smooth motion at high frame rates. */
	function floatTick(rate) {
		const tick = mirv.getDemoTick();
		if (tick === undefined) return undefined;
		const time = mirv.getDemoTime ? mirv.getDemoTime() : undefined;
		if (time === undefined || time === null) return tick;
		const f = time * rate;
		if (tickOffset === null || Math.abs(f + tickOffset - tick) > 1) tickOffset = tick - f;
		return f + tickOffset;
	}

	function pawnOf(controllerIndex) {
		const c = mirv.getEntityFromIndex(controllerIndex);
		if (c === null) return null;
		return mirv.getEntityFromIndex(mirv.getHandleEntryIndex(c.getPlayerPawnHandle()));
	}

	/** Where the player's eyes are right now, as the game draws them. */
	function liveEye() {
		if (!program) return null;
		const index = controllerIndexOf(program.steamId);
		const pawn = index === null ? null : pawnOf(index);
		if (pawn === null) return null;
		const o = pawn.getRenderEyeOrigin();
		const a = pawn.getRenderEyeAngles();
		return { x: o[0], y: o[1], z: o[2], pitch: a[0], yaw: a[1] };
	}

	function localObserverMode() {
		const local = mirv.getEntityFromSplitScreenPlayer(0);
		if (local === null) return null;
		const pawn = mirv.getEntityFromIndex(mirv.getHandleEntryIndex(local.getPlayerPawnHandle()));
		return pawn === null ? null : pawn.getObserverMode();
	}

	function poseAt(keys, t) {
		if (t <= keys[0][0]) return keyPose(keys[0]);
		if (t >= keys[keys.length - 1][0]) return keyPose(keys[keys.length - 1]);
		let lo = 0;
		let hi = keys.length - 1;
		while (hi - lo > 1) {
			const mid = (lo + hi) >> 1;
			if (keys[mid][0] <= t) lo = mid;
			else hi = mid;
		}
		const a = keys[lo];
		const b = keys[hi];
		return mix(keyPose(a), keyPose(b), (t - a[0]) / (b[0] - a[0]));
	}

	function keyPose(k) {
		return { x: k[1], y: k[2], z: k[3], pitch: k[4], yaw: k[5] };
	}

	function view(p) {
		return { x: p.x, y: p.y, z: p.z, rX: p.pitch, rY: p.yaw, rZ: 0 };
	}

	function cameraFrame() {
		if (!program) return undefined;
		const t = floatTick(program.tickRate);
		if (t === undefined) return undefined;
		const shot = program.shots.find((s) => s.start <= t && t <= s.end);
		const eye = liveEye();

		if (shot) {
			if (!override || override.shot !== shot) {
				// third person: free camera, so the player model shows and the first-person gun doesn't
				mirv.exec(program.freeMode);
				override = { shot: shot };
			}
			let pose = poseAt(shot.keys, t);
			if (eye && shot.blendIn > 0 && t < shot.start + shot.blendIn) pose = mix(eye, pose, smooth((t - shot.start) / shot.blendIn));
			if (eye && shot.blendOut > 0 && t > shot.end - shot.blendOut) pose = mix(pose, eye, smooth((t - (shot.end - shot.blendOut)) / shot.blendOut));
			return view(pose);
		}

		if (override) {
			// back to first person: keep showing the live eye view until the game has switched
			if (override.handover === undefined) {
				const index = controllerIndexOf(program.steamId);
				if (index !== null) mirv.exec('spec_player ' + index);
				mirv.exec(program.eyeMode);
				override = { handover: 0 };
			}
			override.handover++;
			const index = controllerIndexOf(program.steamId);
			const done = localObserverMode() === program.eyeModeValue && observedControllerIndex() === index;
			if (done || override.handover > 30 || !eye) {
				override = null;
				return undefined;
			}
			return view(eye);
		}
		return undefined;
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
				case 'camera':
					if (msg.program && msg.program.shots && msg.program.shots.length) {
						program = {
							steamId: String(msg.program.steamId),
							tickRate: msg.program.tickRate || 64,
							freeMode: msg.program.freeMode || 'spec_mode 4',
							eyeMode: msg.program.eyeMode || 'spec_mode 2',
							eyeModeValue: msg.program.eyeModeValue === undefined ? 2 : msg.program.eyeModeValue,
							shots: msg.program.shots,
						};
					} else {
						program = null;
					}
					override = null;
					tickOffset = null;
					send({ id: msg.id, ok: true });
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

	const hasCamera = Boolean(mirv.events.cViewRenderSetupView);
	if (hasCamera) mirv.events.cViewRenderSetupView.on(ID, () => cameraFrame());
	mirv.events.recordStart.on(ID, (e) => send({ event: 'recordStart', takeFolder: e.takeFolder }));
	mirv.events.recordEnd.on(ID, () => send({ event: 'recordEnd' }));

	g[ID] = {
		stop: () => {
			mirv.events.clientFrameStageNotify.off(ID);
			if (hasCamera) mirv.events.cViewRenderSetupView.off(ID);
			mirv.events.recordStart.off(ID);
			mirv.events.recordEnd.off(ID);
			drop();
		},
	};

	log('loaded, connecting to ' + ADDRESS);
	connect();
}

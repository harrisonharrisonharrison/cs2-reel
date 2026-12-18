// Starting CS2 under HLAE with the cs2-reel agent loaded, and putting demos where CS2 can play them.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AGENT_TEMPLATE = fileURLToPath(new URL('../../hlae/cs2reel-agent.js', import.meta.url));
export const DEMO_FOLDER = 'cs2reel'; // under game/csgo

const fwd = (p) => p.replaceAll('\\', '/');
// HLAE and CS2 are Windows programs: build their paths the Windows way wherever this runs.
const win = path.win32;

export function cs2Paths(cs2Path) {
  const p = process.platform === 'win32' || /^[a-z]:\\/i.test(cs2Path) ? win : path;
  return {
    exe: p.join(cs2Path, 'game', 'bin', 'win64', 'cs2.exe'),
    csgoDir: p.join(cs2Path, 'game', 'csgo'),
  };
}

/** Writes the in-game agent with the port filled in; returns its path. */
export function writeAgent(dataDir, port) {
  const out = path.join(dataDir, 'hlae', 'cs2reel-agent.js');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, fs.readFileSync(AGENT_TEMPLATE, 'utf8').replaceAll('__PORT__', String(port)));
  return out;
}

/** Copies the demo into game/csgo/cs2reel/ and returns the name playdemo takes. */
export function stageDemo(cs2Path, demoPath, name) {
  const dir = path.join(cs2Paths(cs2Path).csgoDir, DEMO_FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${name}.dem`);
  const src = fs.statSync(demoPath);
  if (!fs.existsSync(dest) || fs.statSync(dest).size !== src.size) fs.copyFileSync(demoPath, dest);
  return `${DEMO_FOLDER}/${name}`;
}

export function playdemoCommand(demoArg) {
  return `playdemo ${demoArg}`;
}

/** HLAE's command line: its custom loader injects AfxHookSource2 into cs2.exe. */
export function hlaeArgs(record, { agentPath, demoArg }) {
  const hlaeDir = win.dirname(record.hlaePath);
  const cmdLine = [
    record.launchOptions,
    `-w ${record.width} -h ${record.height}`,
    `+mirv_script_load "${fwd(agentPath)}"`,
    demoArg ? `+${playdemoCommand(demoArg)}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  return [
    '-customLoader',
    '-noGui',
    '-autoStart',
    '-hookDllPath', win.join(hlaeDir, 'x64', 'AfxHookSource2.dll'),
    '-programPath', cs2Paths(record.cs2Path).exe,
    '-cmdLine', cmdLine,
    // What HLAE's own CS2 launcher sets, so cs2.exe doesn't restart itself through Steam.
    '-addEnv', 'SteamGameId=730',
    '-addEnv', 'SteamAppId=730',
    '-addEnv', 'SteamOverlayGameId=730',
    '-addEnv', 'SteamClientLaunch=1',
  ];
}

export function checkInstall(record) {
  const problems = [];
  if (process.platform !== 'win32') problems.push('Recording needs Windows (HLAE and CS2 run there).');
  if (!fs.existsSync(record.hlaePath)) problems.push(`HLAE not found at ${record.hlaePath} (set record.hlaePath).`);
  if (!fs.existsSync(cs2Paths(record.cs2Path).exe)) problems.push(`cs2.exe not found under ${record.cs2Path} (set record.cs2Path).`);
  return problems;
}

/** Whether cs2.exe is running (Windows; elsewhere there's no game to check, so false). */
export function cs2Running() {
  if (process.platform !== 'win32') return false;
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq cs2.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  return /"cs2\.exe"/i.test(r.stdout ?? '');
}

/**
 * Waits until cs2.exe has exited (a game that's quitting takes a few seconds to let go), and
 * closes it by force if it's still there after timeoutMs.
 * @returns 'exited' | 'killed' | 'none' (it wasn't running)
 */
export async function waitForCs2Exit(timeoutMs, { running = cs2Running, kill = killCs2, intervalMs = 500 } = {}) {
  if (!running()) return 'none';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    if (!running()) return 'exited';
  }
  kill();
  for (let i = 0; i < 20 && running(); i++) await new Promise((r) => setTimeout(r, intervalMs));
  return 'killed';
}

function killCs2() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/IM', 'cs2.exe', '/F'], { windowsHide: true });
}

export function launchGame(record, opts) {
  const problems = checkInstall(record);
  if (problems.length) throw new Error(problems.join('\n'));
  const child = spawn(record.hlaePath, hlaeArgs(record, opts), { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

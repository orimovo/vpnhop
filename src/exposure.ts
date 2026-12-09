import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { type Config, getProfile } from './config.ts';
import { startRelay } from './relay.ts';
import type { Tunnels } from './tunnels.ts';

/**
 * Browser mode state. Each exposure is one background relay process with a state file
 * (~/.local/state/vpnhop/exposed/<port>.json). `vpnhop open` adds the apps it starts; the relay
 * re-reads the file every few seconds and stops itself when a rule says so.
 */
export type ExposedApp = { name: string; label: string; pid: number; gui: boolean; startedAt: string };
export type Exposure = {
  vpn: string;
  port: number;
  pid: number;
  route: 'split' | 'all';
  startedAt: string;
  /** Hard stop time (expose --for). */
  until?: string;
  idleMinutes: number;
  stopWhenAppsClose: boolean;
  startedBy: 'expose' | 'open';
  apps: ExposedApp[];
};

export const DEFAULT_PORT = 1080;
const TICK_MS = 5_000;
const LEASE_EVERY_MS = 60_000;

export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'vpnhop', 'exposed');
}
const statePath = (port: number, env?: NodeJS.ProcessEnv) => join(stateDir(env), `${port}.json`);
export const logPath = (port: number, env?: NodeJS.ProcessEnv) => join(stateDir(env), `${port}.log`);

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

export function readExposure(port: number, env?: NodeJS.ProcessEnv): Exposure | undefined {
  try {
    return JSON.parse(readFileSync(statePath(port, env), 'utf8')) as Exposure;
  } catch {
    return undefined;
  }
}

export function writeExposure(e: Exposure, env?: NodeJS.ProcessEnv): void {
  mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
  const path = statePath(e.port, env);
  const temp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, `${JSON.stringify(e, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function removeExposure(port: number, env?: NodeJS.ProcessEnv): void {
  rmSync(statePath(port, env), { force: true });
}

/** Live exposures, sorted by port. State files of relays that died are removed. */
export function listExposures(env?: NodeJS.ProcessEnv): Exposure[] {
  let files: string[] = [];
  try {
    files = readdirSync(stateDir(env)).filter((f) => /^\d+\.json$/.test(f));
  } catch {
    return [];
  }
  const out: Exposure[] = [];
  for (const f of files) {
    const e = readExposure(Number(f.slice(0, -5)), env);
    if (!e) continue;
    if (alive(e.pid)) out.push(e);
    else removeExposure(e.port, env);
  }
  return out.sort((a, b) => a.port - b.port);
}

/** Read-modify-write of one exposure's state, keeping only apps that are still running. */
export function updateExposure(port: number, change: (e: Exposure) => void, env?: NodeJS.ProcessEnv): Exposure | undefined {
  const e = readExposure(port, env);
  if (!e) return undefined;
  e.apps = e.apps.filter((a) => alive(a.pid));
  change(e);
  writeExposure(e, env);
  return e;
}

/** Parses 90m, 2h, 45s, 1h30m. */
export function parseDuration(text: string): number {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text.trim());
  if (!m || !text.trim() || (!m[1] && !m[2] && !m[3])) throw new Error(`Can't read the duration "${text}". Use e.g. 30m, 2h or 1h30m`);
  return ((Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 60 + Number(m[3] ?? 0)) * 1000;
}

export const formatDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}h${m ? `${m}m` : ''}` : m ? `${m}m` : `${s}s`;
};

/** Why an exposure should stop now, or undefined to keep going. Pure, for tests. */
export function stopReason(
  e: Pick<Exposure, 'until' | 'idleMinutes' | 'stopWhenAppsClose' | 'apps'>,
  now: number,
  activity: { active: number; lastActivity: number; appsEverTracked: boolean },
  isAlive: (pid: number) => boolean = alive
): string | undefined {
  if (e.until && now >= Date.parse(e.until)) return 'time limit reached';
  const running = e.apps.filter((a) => isAlive(a.pid));
  if (e.stopWhenAppsClose && activity.appsEverTracked && !running.length) return 'the apps it was opened for have closed';
  if (!running.length && !activity.active && now - activity.lastActivity >= e.idleMinutes * 60_000) return `idle for ${e.idleMinutes}m`;
  return undefined;
}

/** How to start this vpnhop again as a child process. */
export function selfArgv(): string[] {
  return [process.execPath, process.argv[1]!];
}

/** Shell command that runs vpnhop, for adapters' ProxyCommand-style hooks. */
export function selfShell(env: NodeJS.ProcessEnv = process.env): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return env.VPNHOP_LAUNCHER ? q(env.VPNHOP_LAUNCHER) : selfArgv().map(q).join(' ');
}

/** Starts a background relay for `e` and waits until it is listening. */
export async function spawnRelay(e: Omit<Exposure, 'pid' | 'apps' | 'startedAt'>, env: NodeJS.ProcessEnv = process.env): Promise<Exposure> {
  mkdirSync(stateDir(env), { recursive: true, mode: 0o700 });
  const log = openSync(logPath(e.port, env), 'a', 0o600);
  const [node, script] = selfArgv();
  const child = spawn(node!, [script!, '__relay', JSON.stringify(e)], { detached: true, stdio: ['ignore', 'pipe', log], env });
  const ready = await new Promise<string>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`The relay didn't start within 20s; see ${logPath(e.port, env)}`)), 20_000);
    child.stdout!.on('data', (d: Buffer) => {
      out += d.toString();
      if (out.includes('\n')) {
        clearTimeout(timer);
        resolve(out.trim());
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The relay stopped while starting (exit ${code}): ${tail(logPath(e.port, env))}`));
    });
  });
  child.stdout!.destroy();
  child.unref();
  if (!ready.startsWith('ready')) throw new Error(`The relay failed: ${ready}`);
  const state = readExposure(e.port, env);
  if (!state) throw new Error('The relay started but wrote no state');
  return state;
}

const tail = (path: string) => {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').slice(-3).join(' | ');
  } catch {
    return 'no log';
  }
};

/** The background relay process (`vpnhop __relay <json>`). Prints "ready" once listening. */
export async function runRelay(spec: Omit<Exposure, 'pid' | 'apps' | 'startedAt'>, tunnels: Tunnels, loadConfig: () => Config): Promise<void> {
  const log = (s: string) => process.stderr.write(`${new Date().toISOString()} ${s}\n`);
  let vpn = spec.vpn;
  let config = loadConfig();
  let upstream = { socksHost: '127.0.0.1', socksPort: 0 };
  const refresh = async () => {
    const info = await tunnels.proxy(vpn);
    upstream = { socksHost: info.host, socksPort: info.port };
  };
  try {
    await refresh();
  } catch (error) {
    console.log(`error ${(error as Error).message.split('\n')[0]}`);
    process.exit(1);
  }
  let state: Exposure = { ...spec, pid: process.pid, apps: [], startedAt: new Date().toISOString() };
  const relay = await startRelay({
    port: spec.port,
    upstream: () => ({ ...upstream, allowHosts: getProfile(config, vpn).allowHosts, route: state.route }),
    refresh,
    log,
  }).catch((error: NodeJS.ErrnoException) => {
    console.log(`error ${error.code === 'EADDRINUSE' ? `port ${spec.port} is already in use` : error.message}`);
    process.exit(1);
  });
  writeExposure(state);
  log(`exposing ${vpn} on 127.0.0.1:${relay.port} (route ${state.route})`);
  console.log(`ready ${relay.port}`);

  let appsEverTracked = false;
  let lastLease = Date.now();
  let leaseActivity = relay.lastActivity();
  const stop = async (why: string) => {
    log(`stopping: ${why}`);
    clearInterval(timer);
    await relay.close();
    if (readExposure(spec.port)?.pid === process.pid) removeExposure(spec.port);
    try {
      appendFileSync(join(stateDir(), 'history.log'), `${new Date().toISOString()} ${vpn} 127.0.0.1:${spec.port} stopped: ${why}\n`, { mode: 0o600 });
    } catch {}
    process.exit(0);
  };
  const reload = async () => {
    const latest = readExposure(spec.port);
    if (!latest || latest.pid !== process.pid) return stop('its state file was removed');
    state = latest;
    if (state.apps.length) appsEverTracked = true;
    if (latest.vpn !== vpn) {
      log(`switching ${vpn} → ${latest.vpn}`);
      vpn = latest.vpn;
      config = loadConfig();
      await refresh().catch((error: Error) => log(`switch failed: ${error.message}`));
    }
  };
  const timer = setInterval(async () => {
    try {
      await reload();
      const why = stopReason(state, Date.now(), { active: relay.active(), lastActivity: relay.lastActivity(), appsEverTracked });
      if (why) return stop(why);
      // Keep the tunnel's own lease alive while the port is in use.
      if (Date.now() - lastLease >= LEASE_EVERY_MS && (relay.active() || relay.lastActivity() !== leaseActivity)) {
        lastLease = Date.now();
        leaseActivity = relay.lastActivity();
        await refresh().catch((error: Error) => log(`lease refresh failed: ${error.message}`));
      }
    } catch (error) {
      log(`tick failed: ${(error as Error).message}`);
    }
  }, TICK_MS);
  process.on('SIGHUP', () => void reload());
  process.on('SIGTERM', () => void stop('stopped by vpnhop stop'));
  process.on('SIGINT', () => void stop('interrupted'));
}

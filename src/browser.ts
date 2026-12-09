/** Browser mode commands: expose, open, switch, stop, apps, adapters, the menu and the human status view. */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  adaptersDir,
  adapterTemplate,
  KNOWN_APPS,
  loadAdapters,
  PLACEHOLDERS as PLACEHOLDERS_LIST,
  onPath,
  planLaunch,
  resolveApp,
  writePlanFiles,
  type LaunchPlan,
} from './apps.ts';
import * as ui from './clikit/index.ts';
import { type Config, editConfig, getProfile, PROFILE_NAME } from './config.ts';
import {
  alive,
  DEFAULT_PORT,
  type Exposure,
  formatDuration,
  listExposures,
  parseDuration,
  portClients,
  readExposure,
  removeExposure,
  selfArgv,
  selfShell,
  spawnRelay,
  updateExposure,
} from './exposure.ts';
import { socksConnect } from './relay.ts';
import type { Tunnels } from './tunnels.ts';
import { isUserspace } from './userspace.ts';
import { VERSION } from './version.ts';

/** Wrong usage: exits 2, as the CLI standard says. */
export class UsageError extends Error {}
/** The person quit a menu or question: exits 130. */
export class Cancelled extends Error {}

export type Ctx = { p: ui.Profile; tunnels: Tunnels; loadConfig: () => Config };

const PRODUCT: ui.Product = { name: 'vpnhop', version: VERSION, tagline: 'VPN access for one app at a time, without connecting your machine.', logo: 'vpnhop' };
const HOST = '127.0.0.1';

const hhmm = (d: Date | number | string) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** Minimal flag reader: --flag value, --flag, and everything after -- kept apart. */
export function parseArgs(args: string[], valued: string[]) {
  const dash = args.indexOf('--');
  const passthrough = dash >= 0 ? args.slice(dash + 1) : [];
  const list = dash >= 0 ? args.slice(0, dash) : [...args];
  const values: Record<string, string> = {};
  const bools = new Set<string>();
  const pos: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i]!;
    if (!a.startsWith('--')) pos.push(a);
    else if (valued.includes(a)) {
      const v = list[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      values[a] = v;
    } else bools.add(a);
  }
  return { pos, values, has: (f: string) => bools.has(f), passthrough, unknown: (known: string[]) => [...bools].find((b) => !known.includes(b)) };
}

function rejectUnknown(f: ReturnType<typeof parseArgs>, known: string[]) {
  const bad = f.unknown(known);
  if (bad) throw new UsageError(`Unknown option ${bad}`);
}

/** Lets the person pick from rows on a terminal; without one, fails naming what to pass. */
async function pick(ctx: Ctx, title: string, items: ui.Item[], needed: string): Promise<number> {
  if (!ctx.p.interactive) throw new UsageError(needed);
  const s = new ui.Screen(ctx.p);
  s.open();
  try {
    const i = await s.menu((compact) => ui.headerLines(ctx.p, PRODUCT, statusLine(ctx.p), compact), title, items);
    if (i < 0) throw new Cancelled('Nothing chosen');
    return i;
  } finally {
    s.close();
  }
}

function statusLine(p: ui.Profile): string {
  const all = listExposures();
  if (!all.length) return ui.muted(p, 'Nothing exposed');
  const e = all[0]!;
  const apps = e.apps.filter((a) => alive(a.pid)).length;
  const more = all.length > 1 ? ui.muted(p, `  +${all.length - 1} more`) : '';
  return `${ui.mark(p, 'ok')} ${ui.bold(p, e.vpn)} on ${ui.accent(p, `${HOST}:${e.port}`)}${ui.muted(p, apps ? `  ${apps} app${apps > 1 ? 's' : ''} open` : `  ${stopsText(e)}`)}${more}`;
}

function stopsText(e: Exposure): string {
  const apps = e.apps.filter((a) => alive(a.pid));
  if (e.until) return `stops ${hhmm(e.until)}`;
  if (apps.length && e.stopWhenAppsClose) return 'stops when its apps close';
  return `stops if idle ${e.idleMinutes}m`;
}

async function chooseVpn(ctx: Ctx, config: Config, named?: string): Promise<string> {
  const names = Object.keys(config.profiles);
  const vpn = named ?? config.browserMode.defaultVpn ?? (names.length === 1 ? names[0] : undefined);
  if (vpn) {
    getProfile(config, vpn);
    return vpn;
  }
  if (!names.length) throw new UsageError('No VPN profiles yet. Add one with: vpnhop add <name> <file>');
  const i = await pick(
    ctx,
    'Which VPN?',
    names.map((n) => ({ label: n, hint: `${config.profiles[n]!.type}  ${config.profiles[n]!.description ?? ''}`, command: `vpnhop expose ${n}` })),
    `Name a VPN: vpnhop expose <vpn>. Profiles: ${names.join(', ')}`
  );
  return names[i]!;
}

type ExposeOptions = { port?: number; explicitPort: boolean; route?: 'split' | 'all'; forMs?: number; keep: boolean; startedBy: 'expose' | 'open' };

/** Brings the tunnel up and starts a relay for it, or returns the exposure that already serves it. */
async function ensureExposed(ctx: Ctx, vpn: string, o: ExposeOptions): Promise<{ exposure: Exposure; created: boolean }> {
  const { p } = ctx;
  const config = ctx.loadConfig();
  const existing = listExposures().find((e) => e.vpn === vpn);
  if (existing) return { exposure: existing, created: false };
  const started = Date.now();
  const profile = getProfile(config, vpn);
  // A userspace profile's VPN client runs inside the relay, so it starts with the port below.
  if (!isUserspace(profile)) {
    const sp = ui.spinner(p, `Starting the ${vpn} tunnel (${profile.type})`);
    try {
      await ctx.tunnels.proxy(vpn);
    } catch (error) {
      sp.fail(`The ${vpn} tunnel didn't come up`);
      throw error;
    }
    sp.done(`${vpn} tunnel up ${ui.muted(p, `in ${((Date.now() - started) / 1000).toFixed(1)}s`)}`);
  }
  const taken = new Set(listExposures().map((e) => e.port));
  let port = o.port ?? config.browserMode.port ?? DEFAULT_PORT;
  if (taken.has(port)) {
    if (o.explicitPort) throw new UsageError(`Port ${port} already serves ${listExposures().find((e) => e.port === port)!.vpn}. Pick another with --port`);
    while (taken.has(port)) port++;
  }
  const sp2 = ui.spinner(p, isUserspace(profile) ? `Starting ${vpn} in userspace (${profile.type === 'wireguard' ? 'wireproxy' : 'openconnect + ocproxy'}) on ${HOST}:${port}` : `Opening ${HOST}:${port}`);
  for (let attempt = 0; ; attempt++) {
    try {
      const exposure = await spawnRelay({
        vpn,
        port,
        route: o.route ?? config.browserMode.route ?? 'split',
        ...(o.forMs ? { until: new Date(Date.now() + o.forMs).toISOString() } : {}),
        idleMinutes: config.browserMode.idleMinutes ?? 30,
        stopWhenAppsClose: o.keep ? false : (config.browserMode.stopWhenAppsClose ?? true),
        onSleep: config.browserMode.onSleep ?? 'pause',
        startedBy: o.startedBy,
      }, process.env, (profile.connectTimeoutSeconds ?? config.connectTimeoutSeconds) + 20);
      sp2.done(`Listening on ${ui.accent(p, `${HOST}:${port}`)} ${ui.muted(p, 'SOCKS5 and HTTP proxy')}`);
      return { exposure, created: true };
    } catch (error) {
      if (!o.explicitPort && /already in use/.test((error as Error).message) && attempt < 10) {
        port++;
        continue;
      }
      sp2.fail(`Couldn't open ${HOST}:${port}`);
      throw error;
    }
  }
}

function printExposed(ctx: Ctx, e: Exposure): void {
  const { p } = ctx;
  const profile = getProfile(ctx.loadConfig(), e.vpn);
  const hosts = profile.allowHosts?.join(', ');
  ui.line(p);
  ui.line(p, `${ui.mark(p, 'ok')} ${ui.bold(p, e.vpn)} exposed on ${ui.accent(p, `${HOST}:${e.port}`)}`);
  const route = !hosts || hosts === '*'
    ? `everything through ${e.vpn}`
    : e.route === 'split' ? `${hosts} through ${e.vpn}; everything else direct` : `${hosts} through ${e.vpn}; other hosts refused`;
  ui.line(p, `  ${ui.muted(p, ui.pad('route', 7))}${route}`);
  const idle = `when idle ${e.idleMinutes}m${e.stopWhenAppsClose ? ', or when the apps you open have all closed' : ''}`;
  ui.line(p, `  ${ui.muted(p, ui.pad('stops', 7))}${e.until ? `at ${hhmm(e.until)}, or sooner ${idle}` : idle}`);
  ui.line(p, `  ${ui.muted(p, ui.pad('use', 7))}${ui.accent(p, 'vpnhop open chrome')}${ui.muted(p, '  or  ')}${ui.accent(p, `ALL_PROXY=socks5h://${HOST}:${e.port}`)}`);
}

const exposureJson = (e: Exposure) => ({
  vpn: e.vpn,
  host: HOST,
  port: e.port,
  socks: `socks5h://${HOST}:${e.port}`,
  http: `http://${HOST}:${e.port}`,
  route: e.route,
  startedAt: e.startedAt,
  until: e.until ?? null,
  idleMinutes: e.idleMinutes,
  stopWhenAppsClose: e.stopWhenAppsClose,
  apps: e.apps.filter((a) => alive(a.pid)).map(({ name, label, pid, gui }) => ({ name, label, pid, gui })),
  clients: portClients(e.port, e.pid),
});

export async function expose(ctx: Ctx, args: string[]): Promise<void> {
  const f = parseArgs(args, ['--port', '--for']);
  rejectUnknown(f, ['--json', '--all', '--split', '--keep']);
  if (f.has('--all') && f.has('--split')) throw new UsageError('Pick one of --all and --split');
  const config = ctx.loadConfig();
  const vpn = await chooseVpn(ctx, config, f.pos[0]);
  const port = f.values['--port'] ? Number(f.values['--port']) : undefined;
  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) throw new UsageError('--port must be 1024-65535');
  const json = f.has('--json');
  const quiet: ui.Profile = json ? { ...ctx.p, tty: false, out: process.stderr as NodeJS.WriteStream } : ctx.p;
  const { exposure, created } = await ensureExposed({ ...ctx, p: quiet }, vpn, {
    port,
    explicitPort: port !== undefined,
    route: f.has('--all') ? 'all' : f.has('--split') ? 'split' : undefined,
    forMs: f.values['--for'] ? parseDuration(f.values['--for']) : undefined,
    keep: f.has('--keep'),
    startedBy: 'expose',
  });
  if (json) return console.log(JSON.stringify(exposureJson(exposure)));
  if (!created) return ui.line(ctx.p, `${ui.mark(ctx.p, 'ok')} ${ui.bold(ctx.p, vpn)} is already exposed on ${ui.accent(ctx.p, `${HOST}:${exposure.port}`)} ${ui.muted(ctx.p, `(${stopsText(exposure)})`)}`);
  printExposed(ctx, exposure);
}

export async function exposed(ctx: Ctx, args: string[]): Promise<void> {
  const all = listExposures();
  if (args.includes('--json') || !ctx.p.tty) return console.log(JSON.stringify(all.map(exposureJson), null, args.includes('--json') ? undefined : 2));
  printExposures(ctx, all);
}

function printExposures(ctx: Ctx, all: Exposure[]): void {
  const { p } = ctx;
  ui.line(p, ui.bold(p, 'Exposed'));
  if (!all.length) ui.line(p, `${ui.mark(p, 'item')} Nothing. ${ui.accent(p, 'vpnhop expose')}${ui.muted(p, ' or ')}${ui.accent(p, 'vpnhop open <app>')}`);
  for (const e of all) {
    const up = formatDuration(Date.now() - Date.parse(e.startedAt));
    ui.line(p, `${ui.mark(p, 'ok')} ${ui.accent(p, ui.pad(`${HOST}:${e.port}`, 16))}${ui.bold(p, ui.pad(e.vpn, 12))}${ui.pad(e.route, 7)}${ui.muted(p, `up ${up}   ${stopsText(e)}`)}`);
    const apps = e.apps.filter((a) => alive(a.pid));
    if (apps.length) ui.line(p, `  ${ui.muted(p, ui.pad('apps', 7))}${apps.map((a) => `${a.label}${ui.muted(p, ` (${a.name})`)}`).join(', ')}`);
    const clients = portClients(e.port, e.pid);
    if (clients.length)
      ui.line(p, `  ${ui.muted(p, ui.pad('using', 7))}${clients.map((c) => `${c.command}${ui.muted(p, ` pid ${c.pid}, ${c.connections} conn`)}`).join(', ')}`);
  }
}

/** `vpnhop status` on a terminal: exposures, then tunnels. Piped output stays the JSON it always was. */
export async function statusView(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const config = ctx.loadConfig();
  printExposures(ctx, listExposures());
  ui.line(p);
  ui.line(p, ui.bold(p, 'Tunnels'));
  const all = await ctx.tunnels.status();
  const w = Math.max(...all.map((s) => s.profile.length), 4) + 2;
  for (const s of all) {
    const up = s.state === 'connected';
    ui.line(p, `${up ? ui.mark(p, 'ok') : ui.mark(p, 'item')} ${ui.pad(s.profile, w)}${ui.muted(p, ui.pad(s.type, 13))}${up ? `up${s.expiresAt ? ui.muted(p, `  lease until ${hhmm(s.expiresAt)}`) : ''}` : ui.muted(p, s.state)}`);
  }
  const bm = config.browserMode;
  if (bm.defaultVpn || bm.defaultApp) {
    ui.line(p);
    ui.line(p, `${ui.muted(p, 'Defaults  ')}${bm.defaultVpn ? `vpn ${ui.bold(p, bm.defaultVpn)}   ` : ''}${bm.defaultApp ? `app ${ui.bold(p, bm.defaultApp)}` : ''}`);
  }
}

export async function stop(ctx: Ctx, args: string[]): Promise<void> {
  const { p } = ctx;
  const f = parseArgs(args, []);
  rejectUnknown(f, ['--yes', '--json']);
  const target = f.pos[0];
  const all = listExposures();
  const chosen = target ? all.filter((e) => e.vpn === target || String(e.port) === target) : all;
  if (!chosen.length) {
    if (f.has('--json')) return console.log('[]');
    return ui.line(p, `${ui.mark(p, 'item')} Nothing is exposed${target ? ` for ${target}` : ''}.`);
  }
  const stopped: number[] = [];
  for (const e of chosen) {
    const apps = e.apps.filter((a) => alive(a.pid) && a.gui);
    if (apps.length && !f.has('--yes')) {
      const who = `${apps.map((a) => a.label).join(', ')} ${apps.length > 1 ? 'are' : 'is'} using ${e.vpn}.`;
      if (!p.interactive) throw new Error(`${who} Stop it anyway with: vpnhop stop ${e.vpn} --yes`);
      if (!(await ui.confirm(p, `${who} Stop anyway?`, false))) {
        ui.line(p, `${ui.mark(p, 'item')} Left ${e.vpn} exposed.`);
        continue;
      }
    }
    // Removing the state file stops the relay on its next tick (Windows has no SIGTERM handler); SIGTERM is at once.
    removeExposure(e.port);
    if (process.platform !== 'win32')
      try {
        process.kill(e.pid, 'SIGTERM');
      } catch {}
    for (let i = 0; i < 80 && alive(e.pid); i++) await new Promise((r) => setTimeout(r, 100));
    stopped.push(e.port);
    if (!f.has('--json')) {
      ui.line(p, `${ui.mark(p, 'ok')} Stopped exposing ${ui.bold(p, e.vpn)} on ${HOST}:${e.port}.`);
      ui.line(p, `  ${ui.muted(p, 'The tunnel stays up until its lease runs out, so Claude can still use it.')}`);
    }
  }
  if (f.has('--json')) console.log(JSON.stringify(stopped.map((port) => ({ port, stopped: true }))));
}

function vpnFor(config: Config, app: { profile: { vpn?: string } }, flag?: string): string | undefined {
  const live = listExposures();
  return flag ?? app.profile.vpn ?? (live.length === 1 ? live[0]!.vpn : undefined) ?? config.browserMode.defaultVpn ??
    (Object.keys(config.profiles).length === 1 ? Object.keys(config.profiles)[0] : undefined);
}

export async function open(ctx: Ctx, args: string[]): Promise<void> {
  const { p } = ctx;
  const f = parseArgs(args, ['--vpn']);
  rejectUnknown(f, ['--dry-run', '--json', '--keep']);
  const config = ctx.loadConfig();
  let name = f.pos[0] ?? config.browserMode.defaultApp;
  if (!name) {
    const rows = [...Object.keys(config.apps), ...Object.keys(KNOWN_APPS).filter((k) => !config.apps[k])];
    const i = await pick(
      ctx,
      'Open which app?',
      rows.map((n) => ({ label: n, hint: config.apps[n] ? `${config.apps[n]!.adapter}${config.apps[n]!.vpn ? ` via ${config.apps[n]!.vpn}` : ''}` : 'built-in', command: `vpnhop open ${n}` })),
      `Name an app: vpnhop open <app>. Known: ${rows.join(', ')}`
    );
    name = rows[i]!;
  }
  let app;
  try {
    app = resolveApp(config, name);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const passthrough = [...f.pos.slice(1), ...f.passthrough];
  const adapters = loadAdapters(config);
  const vpn = vpnFor(config, app, f.values['--vpn']);
  if (!vpn) throw new UsageError(`Which VPN? Add --vpn <name>, set "vpn" on the app profile, or set browserMode.defaultVpn. Profiles: ${Object.keys(config.profiles).join(', ')}`);
  getProfile(config, vpn);

  if (f.has('--dry-run')) {
    const port = listExposures().find((e) => e.vpn === vpn)?.port ?? config.browserMode.port ?? DEFAULT_PORT;
    const plan = planLaunch({ app, adapters, vpn, host: HOST, port, passthrough, vpnhopCommand: selfShell() });
    return printPlan(ctx, plan, vpn, f.has('--json'));
  }
  // Check the plan before bringing a tunnel up for it.
  planLaunch({ app, adapters, vpn, host: HOST, port: DEFAULT_PORT, passthrough, vpnhopCommand: selfShell() });

  const { exposure } = await ensureExposed(ctx, vpn, { explicitPort: false, keep: f.has('--keep'), startedBy: 'open' });
  const plan = planLaunch({ app, adapters, vpn, host: HOST, port: exposure.port, passthrough, vpnhopCommand: selfShell() });
  const program = plan.argv[0]!;
  if (isAbsolute(program) ? !existsSync(program) : !onPath(program))
    throw new Error(`${program} isn't installed${isAbsolute(program) ? ' there' : ' (not on PATH)'}. Set "vars": {"app": "..."} or "command" on the app profile, or fix the adapter.`);
  writePlanFiles(plan);
  const label = plan.gui ? (app.profile.vars?.app ?? adapters.get(plan.adapter)!.adapter.vars?.app ?? name) : plan.argv.join(' ');
  const cwd = process.env.VPNHOP_CWD ?? process.cwd();
  const env = { ...process.env, ...plan.env };
  delete env.ORIMOVO_IN_SCREEN;

  if (plan.gui) {
    const child = spawn(program, plan.argv.slice(1), { cwd, env, detached: true, stdio: 'ignore', windowsHide: false });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    updateExposure(exposure.port, (e) => e.apps.push({ name, label, pid: child.pid!, gui: true, startedAt: new Date().toISOString() }));
    if (f.has('--json')) return console.log(JSON.stringify({ app: name, pid: child.pid, ...exposureJson(readExposure(exposure.port) ?? exposure) }));
    ui.line(p, `${ui.mark(p, 'ok')} Opened ${ui.bold(p, label)}${label !== name ? ui.muted(p, ` (${name})`) : ''} through ${ui.bold(p, vpn)}`);
    ui.line(p, `  ${ui.muted(p, ui.pad('profile', 9))}${plan.profileDir}`);
    ui.line(p, `  ${ui.muted(p, ui.pad('proxy', 9))}${HOST}:${exposure.port}`);
    return;
  }

  if (p.tty) ui.line(p, ui.muted(p, `${p.unicode ? '›' : '>'} ${plan.argv.join(' ')}  via ${vpn} on ${HOST}:${exposure.port}`));
  const child = spawn(program, plan.argv.slice(1), { cwd, env, stdio: 'inherit' });
  const ignore = () => {};
  process.on('SIGINT', ignore);
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    updateExposure(exposure.port, (e) => e.apps.push({ name, label, pid: child.pid!, gui: false, startedAt: new Date().toISOString() }));
    const code = await new Promise<number>((resolve) => child.once('exit', (c, sig) => resolve(c ?? (sig ? 128 + 2 : 1))));
    process.exitCode = code;
  } finally {
    process.off('SIGINT', ignore);
    updateExposure(exposure.port, (e) => (e.apps = e.apps.filter((a) => a.pid !== child.pid)));
  }
}

function printPlan(ctx: Ctx, plan: LaunchPlan, vpn: string, json: boolean): void {
  if (json) return console.log(JSON.stringify({ ...plan, vpn }, null, 2));
  const { p } = ctx;
  ui.line(p, `${ui.bold(p, plan.name)} ${ui.muted(p, `adapter ${plan.adapter}, ${plan.gui ? 'app (tracked)' : 'command'}, via ${vpn}`)}`);
  ui.line(p, `  ${ui.muted(p, ui.pad('run', 7))}${plan.argv.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
  for (const [k, v] of Object.entries(plan.env)) ui.line(p, `  ${ui.muted(p, ui.pad('env', 7))}${k}=${v}`);
  for (const f of plan.files) ui.line(p, `  ${ui.muted(p, ui.pad('file', 7))}${f.path} ${ui.muted(p, `(${f.contents.split('\n').filter(Boolean).length} lines)`)}`);
}

export async function switchCmd(ctx: Ctx, args: string[]): Promise<void> {
  const { p } = ctx;
  const f = parseArgs(args, ['--port']);
  rejectUnknown(f, ['--json']);
  const config = ctx.loadConfig();
  let [what, name] = f.pos;
  if (!what) {
    const live = listExposures();
    const i = await pick(ctx, 'Switch what?', [
      { label: 'VPN profile', hint: live[0] ? `${live[0].vpn} behind ${HOST}:${live[0].port}` : `default ${config.browserMode.defaultVpn ?? 'not set'}`, command: 'vpnhop switch vpn' },
      { label: 'App profile', hint: `vpnhop open starts ${config.browserMode.defaultApp ?? 'nothing by default'}`, command: 'vpnhop switch app' },
    ], 'Switch what? vpnhop switch vpn <name> or vpnhop switch app <name>');
    what = i === 0 ? 'vpn' : 'app';
  }
  if (what !== 'vpn' && what !== 'app') throw new UsageError('Switch what? vpnhop switch vpn <name> or vpnhop switch app <name>');
  if (!name) {
    const rows = what === 'vpn' ? Object.keys(config.profiles) : [...Object.keys(config.apps), ...Object.keys(KNOWN_APPS).filter((k) => !config.apps[k])];
    const i = await pick(ctx, what === 'vpn' ? 'Which VPN behind the port?' : 'Which app should vpnhop open start?',
      rows.map((n) => ({ label: n, hint: what === 'vpn' ? config.profiles[n]!.type : (config.apps[n]?.adapter ?? 'built-in'), command: `vpnhop switch ${what} ${n}` })),
      `Name one: vpnhop switch ${what} <name>. Choices: ${rows.join(', ')}`);
    name = rows[i]!;
  }

  if (what === 'app') {
    resolveApp(config, name);
    if (!PROFILE_NAME.test(name)) throw new UsageError(`"${name}" can't be a default app; save it as an app profile first`);
    editConfig((raw) => {
      raw.browserMode = { ...(raw.browserMode ?? {}), defaultApp: name };
    }, config.path);
    if (f.has('--json')) return console.log(JSON.stringify({ defaultApp: name }));
    return ui.line(p, `${ui.mark(p, 'ok')} ${ui.accent(p, 'vpnhop open')} now starts ${ui.bold(p, name)}.`);
  }

  getProfile(config, name);
  const live = listExposures();
  const port = f.values['--port'] ? Number(f.values['--port']) : undefined;
  const target = port !== undefined ? live.find((e) => e.port === port) : live.find((e) => e.port === (config.browserMode.port ?? DEFAULT_PORT)) ?? (live.length === 1 ? live[0] : undefined);
  if (port !== undefined && !target) throw new UsageError(`Nothing is exposed on port ${port}`);
  if (!target) {
    editConfig((raw) => {
      raw.browserMode = { ...(raw.browserMode ?? {}), defaultVpn: name };
    }, config.path);
    if (f.has('--json')) return console.log(JSON.stringify({ defaultVpn: name, exposed: false }));
    if (live.length > 1) return ui.line(p, `${ui.mark(p, 'warn')} Several ports are exposed; name one with --port. ${ui.bold(p, name)} is now the default VPN.`);
    return ui.line(p, `${ui.mark(p, 'ok')} Nothing is exposed. ${ui.bold(p, name)} is now the default VPN for ${ui.accent(p, 'vpnhop expose')}.`);
  }
  if (target.vpn === name) return ui.line(p, `${ui.mark(p, 'ok')} ${HOST}:${target.port} already goes through ${ui.bold(p, name)}.`);
  if (live.some((e) => e.vpn === name)) throw new UsageError(`${name} is already exposed on another port; stop it first (vpnhop stop ${name})`);
  const sp = ui.spinner(p, `Starting the ${name} tunnel`);
  try {
    await ctx.tunnels.proxy(name);
  } catch (error) {
    sp.fail(`The ${name} tunnel didn't come up; ${HOST}:${target.port} still goes through ${target.vpn}`);
    throw error;
  }
  sp.done(`${name} tunnel up`);
  const from = target.vpn;
  const updated = updateExposure(target.port, (e) => (e.vpn = name))!;
  // The relay re-reads its state every few seconds; SIGHUP makes it immediate where signals exist.
  if (process.platform !== 'win32') process.kill(target.pid, 'SIGHUP');
  if (f.has('--json')) return console.log(JSON.stringify(exposureJson(updated)));
  ui.line(p, `${ui.mark(p, 'ok')} ${ui.accent(p, `${HOST}:${target.port}`)} now goes through ${ui.bold(p, name)}`);
  ui.line(p, `  ${ui.muted(p, `Open connections finish on ${from}; new ones use ${name}. Apps keep their settings.`)}`);
  for (const a of updated.apps.filter((x) => x.gui)) ui.line(p, `${ui.mark(p, 'warn')} ${a.label} is open: reload its tabs, pages from ${from} stay in its cache.`);
}

export async function apps(ctx: Ctx, args: string[]): Promise<void> {
  const { p } = ctx;
  const [sub, ...rest] = args;
  if (sub === 'add') return appsAdd(ctx, rest);
  if (sub === 'remove') return appsRemove(ctx, rest);
  if (sub && sub !== '--json') throw new UsageError('Usage: vpnhop apps [--json] | apps add <name> --adapter A [...] | apps remove <name>');
  const config = ctx.loadConfig();
  const adapters = loadAdapters(config);
  if (args.includes('--json') || !p.tty)
    return console.log(JSON.stringify({ apps: config.apps, known: KNOWN_APPS, adapters: Object.fromEntries([...adapters].map(([n, a]) => [n, { source: a.source, description: a.adapter.description }])), defaultApp: config.browserMode.defaultApp ?? null }, null, 2));
  ui.line(p, ui.bold(p, 'App profiles'));
  if (!Object.keys(config.apps).length) ui.line(p, `${ui.mark(p, 'item')} None yet. ${ui.accent(p, 'vpnhop apps add work-chrome --adapter chromium --vpn <vpn>')}`);
  for (const [n, a] of Object.entries(config.apps))
    ui.line(p, `${n === config.browserMode.defaultApp ? ui.mark(p, 'pick') : ' '} ${ui.pad(n, 16)}${ui.muted(p, ui.pad(a.adapter, 11))}${a.vpn ? `via ${a.vpn}` : ui.muted(p, 'any vpn')}${a.description ? ui.muted(p, `  ${a.description}`) : ''}`);
  ui.line(p);
  ui.line(p, `${ui.bold(p, 'Known apps')}${ui.muted(p, '  no profile needed; any command on PATH works too')}`);
  for (const [n, a] of Object.entries(KNOWN_APPS)) ui.line(p, `  ${ui.pad(n, 16)}${ui.muted(p, ui.pad(a.adapter, 11))}${a.vars?.app ?? ''}`);
  ui.line(p);
  ui.line(p, ui.bold(p, 'Adapters'));
  for (const [n, a] of adapters) ui.line(p, `  ${ui.pad(n, 16)}${ui.muted(p, a.source === 'built-in' ? 'built-in  ' : 'file      ')}${a.adapter.description ?? ''}`);
  ui.line(p);
  ui.line(p, ui.muted(p, `New adapter: vpnhop adapters new <name>   (writes ${adaptersDir(config)}/<name>.json)`));
}

async function appsAdd(ctx: Ctx, args: string[]): Promise<void> {
  const f = parseArgs(args, ['--adapter', '--vpn', '--app', '--command', '--description', '--var']);
  const vars: Record<string, string> = {};
  // --var may repeat; parseArgs keeps the last, so read them all here.
  for (let i = 0; i < args.length; i++) if (args[i] === '--var') {
    const m = /^([a-zA-Z][a-zA-Z0-9]*)=(.*)$/.exec(args[i + 1] ?? '');
    if (!m) throw new UsageError('--var needs name=value');
    vars[m[1]!] = m[2]!;
  }
  rejectUnknown(f, ['--shared', '--json']);
  const [name] = f.pos;
  const adapter = f.values['--adapter'];
  if (!name || !adapter) throw new UsageError('Usage: vpnhop apps add <name> --adapter <adapter> [--vpn V] [--app "App Name"] [--command "prog args"] [--var k=v] [--shared]');
  if (!PROFILE_NAME.test(name)) throw new UsageError('App names are lowercase letters, digits, - and _');
  const config = ctx.loadConfig();
  if (!loadAdapters(config).has(adapter)) throw new UsageError(`No adapter "${adapter}". See vpnhop apps`);
  if (f.values['--vpn']) getProfile(config, f.values['--vpn']);
  if (f.values['--app']) vars.app = f.values['--app'];
  const profile = {
    adapter,
    ...(f.values['--vpn'] ? { vpn: f.values['--vpn'] } : {}),
    ...(f.values['--description'] ? { description: f.values['--description'] } : {}),
    ...(f.values['--command'] ? { command: f.values['--command'].split(/\s+/).filter(Boolean) } : {}),
    ...(Object.keys(vars).length ? { vars } : {}),
    ...(f.has('--shared') ? { isolated: false } : {}),
  };
  editConfig((raw) => {
    raw.apps = { ...(raw.apps ?? {}), [name]: profile };
  }, config.path);
  if (f.has('--json')) return console.log(JSON.stringify({ [name]: profile }));
  ui.line(ctx.p, `${ui.mark(ctx.p, 'ok')} Saved app profile ${ui.bold(ctx.p, name)}. Try ${ui.accent(ctx.p, `vpnhop open ${name} --dry-run`)}`);
}

async function appsRemove(ctx: Ctx, args: string[]): Promise<void> {
  const [name] = args;
  if (!name) throw new UsageError('Usage: vpnhop apps remove <name>');
  const config = ctx.loadConfig();
  if (!config.apps[name]) throw new UsageError(`No app profile "${name}"`);
  editConfig((raw) => {
    delete raw.apps?.[name];
    if (raw.browserMode?.defaultApp === name) delete raw.browserMode.defaultApp;
  }, config.path);
  ui.line(ctx.p, `${ui.mark(ctx.p, 'ok')} Removed app profile ${ui.bold(ctx.p, name)}. Its browser profile folder is kept.`);
}

export async function adapters(ctx: Ctx, args: string[]): Promise<void> {
  const { p } = ctx;
  const [sub, name, ...rest] = args;
  const config = ctx.loadConfig();
  if (sub === 'new') {
    if (!name || !PROFILE_NAME.test(name)) throw new UsageError('Usage: vpnhop adapters new <name> [--gui|--cli]   (lowercase letters, digits, - and _)');
    const dir = adaptersDir(config);
    const path = join(dir, `${name}.json`);
    if (existsSync(path)) throw new UsageError(`${path} already exists`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const from = rest.find((a) => a.startsWith('--from='))?.slice(7);
    const base = from ? loadAdapters(config).get(from)?.adapter : adapterTemplate(rest.includes('--gui') ? 'gui' : 'cli');
    if (!base) throw new UsageError(`No adapter "${from}" to copy`);
    writeFileSync(path, `${JSON.stringify(base, null, 2)}\n`, { mode: 0o600 });
    ui.line(p, `${ui.mark(p, 'ok')} Wrote ${ui.accent(p, path)}`);
    ui.line(p, `  ${ui.muted(p, 'Edit it, then:')} ${ui.accent(p, `vpnhop apps add my-app --adapter ${name}`)} ${ui.muted(p, 'and')} ${ui.accent(p, 'vpnhop open my-app --dry-run')}`);
    ui.line(p, `  ${ui.muted(p, 'Placeholders:')} ${Object.keys(PLACEHOLDERS_LIST).map((k) => `{${k}}`).join(' ')} ${ui.muted(p, 'plus your own "vars"')}`);
    return;
  }
  if (sub === 'show') {
    const a = name && loadAdapters(config).get(name);
    if (!a) throw new UsageError(`No adapter "${name ?? ''}". See vpnhop adapters`);
    return console.log(JSON.stringify(a.adapter, null, 2));
  }
  if (sub && sub !== '--json') throw new UsageError('Usage: vpnhop adapters [--json] | adapters new <name> [--gui|--cli|--from=<adapter>] | adapters show <name>');
  const all = loadAdapters(config);
  if (sub === '--json' || !p.tty) return console.log(JSON.stringify(Object.fromEntries([...all].map(([n, a]) => [n, { source: a.source, ...a.adapter }])), null, 2));
  for (const [n, a] of all) ui.line(p, `${ui.pad(n, 14)}${ui.muted(p, a.source === 'built-in' ? 'built-in  ' : 'file      ')}${a.adapter.description ?? ''}`);
  ui.line(p);
  ui.line(p, ui.muted(p, `Your adapters live in ${adaptersDir(config)}. Start one with vpnhop adapters new <name> [--gui|--cli|--from=chromium].`));
}


/** `vpnhop pipe --proxy host:port <host> <port>`: stdin/stdout through the port, for ssh's ProxyCommand. */
export async function pipe(args: string[]): Promise<void> {
  const f = parseArgs(args, ['--proxy']);
  const [host, portText] = f.pos;
  const m = /^(.+):(\d+)$/.exec(f.values['--proxy'] ?? `${HOST}:${DEFAULT_PORT}`);
  if (!host || !portText || !m) throw new UsageError('Usage: vpnhop pipe [--proxy 127.0.0.1:1080] <host> <port>');
  const { socket, rest } = await socksConnect(m[1]!, Number(m[2]), host, Number(portText));
  if (rest.length) process.stdout.write(rest);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.resume();
  await new Promise((r) => socket.on('close', r));
}

export function aboutCmd(ctx: Ctx, args: string[]): void {
  const config = (() => {
    try {
      return ctx.loadConfig();
    } catch {
      return undefined;
    }
  })();
  if (args.includes('--short') || !ctx.p.tty) return console.log(`vpnhop ${VERSION}`);
  ui.about(ctx.p, PRODUCT, [
    ['config', config?.path ?? 'none yet'],
    ['profiles', config ? `${Object.keys(config.profiles).length} VPN, ${Object.keys(config.apps).length} app` : '0'],
    ['exposed', listExposures().map((e) => `${e.vpn} on ${HOST}:${e.port}`).join(', ') || 'nothing'],
    ['secrets', 'keyhop (Touch ID)'],
  ]);
}

/** The full-screen menu, shown when vpnhop runs with no arguments on a terminal. */
export async function menu(ctx: Ctx): Promise<void> {
  const { p } = ctx;
  const s = new ui.Screen(p);
  s.open();
  try {
    for (;;) {
      const config = (() => {
        try {
          return ctx.loadConfig();
        } catch {
          return undefined;
        }
      })();
      const live = listExposures();
      const items: (ui.Item & { args: string[] })[] = [
        { label: 'Expose a VPN', hint: live[0] ? `${live[0].vpn} is on ${HOST}:${live[0].port}` : `serve ${config?.browserMode.defaultVpn ?? 'a VPN'} on a local port`, command: 'vpnhop expose', args: ['expose'] },
        { label: 'Open an app', hint: config?.browserMode.defaultApp ? `${config.browserMode.defaultApp} through the VPN` : 'a browser or CLI through the VPN', command: 'vpnhop open', args: ['open'] },
        { label: 'Switch', hint: 'VPN profile or app profile', command: 'vpnhop switch', args: ['switch'] },
        { label: 'Status', hint: 'what is exposed and when it stops', command: 'vpnhop status', args: ['status'] },
        { label: 'Stop exposing', hint: live.map((e) => e.vpn).join(', ') || 'nothing is exposed', command: 'vpnhop stop', args: ['stop'] },
        { label: 'App profiles', hint: `${Object.keys(config?.apps ?? {}).length} profiles, adapters`, command: 'vpnhop apps', args: ['apps'] },
        { label: 'VPN profiles', hint: Object.keys(config?.profiles ?? {}).join(', ') || 'none yet', command: 'vpnhop list', args: ['list'] },
        { label: 'About', hint: 'version and credits', command: 'vpnhop about', args: ['about'] },
      ];
      const header = (compact: boolean) => ui.headerLines(p, PRODUCT, statusLine(p), compact);
      const i = await s.menu(header, 'What would you like to do?', items);
      if (i < 0) {
        process.exitCode = 130;
        return;
      }
      const back = await s.run(header(true), [...selfArgv(), ...items[i]!.args], items[i]!.command);
      if (!back) return;
    }
  } finally {
    s.close();
  }
}

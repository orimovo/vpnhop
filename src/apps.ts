import { accessSync, constants, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { type AppProfile, type Config, PROFILE_NAME } from './config.ts';

/**
 * An adapter knows how to point one kind of app at the local port. The built-ins below use the
 * same format as the JSON files people add to ~/.config/vpnhop/adapters/, so a new adapter is a
 * file, not code. {placeholders} are filled from the values listed in PLACEHOLDERS, the adapter's
 * `vars`, and the app profile's `vars`; `{{` is a literal brace.
 */
const Command = z.array(z.string().min(1)).min(1);
export const Adapter = z
  .object({
    description: z.string().optional(),
    gui: z.boolean().optional().describe('A long-running app: tracked, and exposure can stop when it quits.'),
    command: z.union([Command, z.object({ darwin: Command.optional(), linux: Command.optional(), win32: Command.optional() }).strict()]).optional(),
    args: z.array(z.string()).optional().describe('Added after the command, before any args given after --.'),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
    files: z.record(z.string(), z.string()).optional().describe('Path → contents, written before launch (e.g. a browser profile).'),
    vars: z.record(z.string(), z.string()).optional().describe('Defaults for placeholders.'),
    platformVars: z
      .object({ darwin: z.record(z.string(), z.string()).optional(), linux: z.record(z.string(), z.string()).optional(), win32: z.record(z.string(), z.string()).optional() })
      .strict()
      .optional(),
  })
  .strict();
export type Adapter = z.infer<typeof Adapter>;

export const PLACEHOLDERS: Record<string, string> = {
  host: 'the relay host, 127.0.0.1',
  port: 'the relay port, e.g. 1080',
  socks: 'socks5://127.0.0.1:1080',
  socksh: 'socks5h://127.0.0.1:1080 (names resolved inside the tunnel)',
  http: 'http://127.0.0.1:1080 (the same port speaks HTTP proxy)',
  profileDir: "the app profile's own folder, ~/.local/share/vpnhop/apps/<name>",
  name: 'the app profile name',
  vpn: 'the VPN profile name',
  vpnhop: 'a shell command that runs vpnhop, for ProxyCommand-style hooks',
};

const CHROMIUM_ARGS = [
  '--user-data-dir={profileDir}',
  '--proxy-server=socks5://{host}:{port}',
  // Chrome resolves names through a SOCKS5 proxy; this stops any lookup that bypasses it.
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE {host}',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--disable-quic',
  '--no-first-run',
  '--no-default-browser-check',
];

export const BUILTIN_ADAPTERS: Record<string, Adapter> = {
  chromium: {
    description: 'Chrome, Edge, Brave, Chromium: own profile folder, SOCKS5 with remote DNS, WebRTC and QUIC off',
    gui: true,
    command: { darwin: ['/Applications/{app}.app/Contents/MacOS/{app}'], linux: ['{linuxCommand}'], win32: ['{winPath}'] },
    args: CHROMIUM_ARGS,
    vars: { app: 'Google Chrome', linuxCommand: 'google-chrome', winPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
  },
  firefox: {
    description: 'Firefox: own profile with SOCKS5, remote DNS, WebRTC and HTTP/3 off',
    gui: true,
    command: { darwin: ['/Applications/{app}.app/Contents/MacOS/firefox'], linux: ['firefox'], win32: ['C:\\Program Files\\Mozilla Firefox\\firefox.exe'] },
    args: ['-profile', '{profileDir}', '-no-remote'],
    vars: { app: 'Firefox' },
    files: {
      '{profileDir}/user.js': [
        'user_pref("network.proxy.type", 1);',
        'user_pref("network.proxy.socks", "{host}");',
        'user_pref("network.proxy.socks_port", {port});',
        'user_pref("network.proxy.socks_version", 5);',
        'user_pref("network.proxy.socks_remote_dns", true);',
        'user_pref("network.proxy.no_proxies_on", "");',
        'user_pref("media.peerconnection.enabled", false);',
        'user_pref("network.http.http3.enable", false);',
        'user_pref("browser.shell.checkDefaultBrowser", false);',
        '',
      ].join('\n'),
    },
  },
  env: {
    description: 'Any CLI that reads proxy variables: curl, git, gh, aws, kubectl, terraform, npm, pip, Go tools',
    env: {
      ALL_PROXY: '{socksh}',
      all_proxy: '{socksh}',
      HTTPS_PROXY: '{http}',
      https_proxy: '{http}',
      HTTP_PROXY: '{http}',
      http_proxy: '{http}',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    },
  },
  ssh: {
    description: 'ssh through the port with a ProxyCommand (also scp, sftp via their own -o)',
    command: ['ssh'],
    args: ['-o', 'ProxyCommand={vpnhop} pipe --proxy {host}:{port} %h %p'],
  },
};

/** Names `vpnhop open` knows without an app profile. */
export const KNOWN_APPS: Record<string, AppProfile> = {
  chrome: { adapter: 'chromium', vars: { app: 'Google Chrome', linuxCommand: 'google-chrome', winPath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' } },
  chromium: { adapter: 'chromium', vars: { app: 'Chromium', linuxCommand: 'chromium', winPath: 'chromium.exe' } },
  edge: { adapter: 'chromium', vars: { app: 'Microsoft Edge', linuxCommand: 'microsoft-edge', winPath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' } },
  brave: { adapter: 'chromium', vars: { app: 'Brave Browser', linuxCommand: 'brave-browser', winPath: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe' } },
  firefox: { adapter: 'firefox' },
  ssh: { adapter: 'ssh' },
};

const xdg = (name: string, fallback: string, env: NodeJS.ProcessEnv) => env[name] || join(homedir(), fallback);
export const adaptersDir = (config: Config) => join(dirname(config.path), 'adapters');
export const appsDataDir = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform) =>
  platform === 'win32' && !env.XDG_DATA_HOME
    ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'vpnhop', 'apps')
    : join(xdg('XDG_DATA_HOME', '.local/share', env), 'vpnhop', 'apps');

export type AdapterInfo = { name: string; adapter: Adapter; source: 'built-in' | string };

/** Built-in adapters, then every adapters/<name>.json (which may replace a built-in of the same name). */
export function loadAdapters(config: Config): Map<string, AdapterInfo> {
  const out = new Map<string, AdapterInfo>(Object.entries(BUILTIN_ADAPTERS).map(([name, adapter]) => [name, { name, adapter, source: 'built-in' }]));
  const dir = adaptersDir(config);
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const file of files.sort()) {
    const name = file.slice(0, -5);
    const path = join(dir, file);
    if (!PROFILE_NAME.test(name)) throw new Error(`Adapter file ${path}: name must be lowercase letters, digits, - and _`);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`Adapter ${path} is not valid JSON: ${(error as Error).message}`);
    }
    const parsed = Adapter.safeParse(raw);
    if (!parsed.success) throw new Error(`Adapter ${path} is invalid:\n${z.prettifyError(parsed.error)}`);
    out.set(name, { name, adapter: parsed.data, source: path });
  }
  return out;
}

export type ResolvedApp = { name: string; profile: AppProfile; from: 'profile' | 'known' | 'path' };

/** An app profile from config, a known app name, or any command on PATH (run with the env adapter). */
export function resolveApp(config: Config, name: string, env: NodeJS.ProcessEnv = process.env): ResolvedApp {
  if (Object.hasOwn(config.apps, name)) return { name, profile: config.apps[name]!, from: 'profile' };
  if (Object.hasOwn(KNOWN_APPS, name)) return { name, profile: KNOWN_APPS[name]!, from: 'known' };
  if (onPath(name, env)) return { name, profile: { adapter: 'env', command: [name] }, from: 'path' };
  const profiles = Object.keys(config.apps);
  throw new Error(
    `No app profile, known app or command named "${name}". ` +
      `App profiles: ${profiles.join(', ') || 'none'}. Known apps: ${Object.keys(KNOWN_APPS).join(', ')}.`
  );
}

export function onPath(cmd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (isAbsolute(cmd) || cmd.includes('/')) return isExecutable(cmd);
  // Windows looks for name.exe, name.cmd, ... in each PATH folder.
  const exts = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')] : [''];
  return (env.PATH ?? env.Path ?? '').split(delimiter).some((d) => d && exts.some((x) => isExecutable(join(d, cmd + x))));
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Fills {placeholders}; `{{` and `}}` are literal braces. Unknown names are an error. */
export function fill(template: string, values: Record<string, string>, where: string): string {
  return template.replace(/\{\{|\}\}|\{([a-zA-Z][a-zA-Z0-9]*)\}/g, (m, key: string | undefined) => {
    if (m === '{{') return '{';
    if (m === '}}') return '}';
    const v = values[key!];
    if (v === undefined) throw new Error(`${where}: unknown placeholder {${key}}. Known: ${Object.keys(values).sort().join(', ')}`);
    return v;
  });
}

export type LaunchPlan = {
  name: string;
  adapter: string;
  gui: boolean;
  argv: string[];
  env: Record<string, string>;
  files: { path: string; contents: string }[];
  profileDir: string;
};

export type PlanInput = {
  app: ResolvedApp;
  adapters: Map<string, AdapterInfo>;
  vpn: string;
  host: string;
  port: number;
  passthrough: string[];
  platform?: NodeJS.Platform;
  vpnhopCommand: string;
  env?: NodeJS.ProcessEnv;
};

/** Works out exactly what `vpnhop open` will run, without running it. */
export function planLaunch(input: PlanInput): LaunchPlan {
  const { app, host, port } = input;
  const platform = input.platform ?? process.platform;
  const info = input.adapters.get(app.profile.adapter);
  if (!info) throw new Error(`App "${app.name}" uses adapter "${app.profile.adapter}", which doesn't exist. Adapters: ${[...input.adapters.keys()].join(', ')}`);
  const a = info.adapter;
  const where = `adapter "${info.name}" (${info.source})`;
  const isolated = app.profile.isolated ?? true;
  const profileDir = join(appsDataDir(input.env, platform), isolated ? app.name : `${app.profile.adapter}-shared`);
  const plat = platform === 'darwin' || platform === 'linux' || platform === 'win32' ? platform : undefined;
  const values: Record<string, string> = {
    ...(a.vars ?? {}),
    ...((plat && a.platformVars?.[plat]) ?? {}),
    ...(app.profile.vars ?? {}),
    host,
    port: String(port),
    socks: `socks5://${host}:${port}`,
    socksh: `socks5h://${host}:${port}`,
    http: `http://${host}:${port}`,
    profileDir,
    name: app.name,
    vpn: input.vpn,
    vpnhop: input.vpnhopCommand,
  };
  let command = app.profile.command;
  if (!command && a.command) command = Array.isArray(a.command) ? a.command : plat ? a.command[plat] : undefined;
  if (!command) {
    if (a.command) throw new Error(`${where} has no command for ${platform}`);
    command = [app.name];
  }
  const argv = [...command, ...(a.args ?? [])].map((s) => fill(s, values, where));
  const env = Object.fromEntries(Object.entries(a.env ?? {}).map(([k, v]) => [k, fill(v, values, where)]));
  const files = Object.entries(a.files ?? {}).map(([p, c]) => {
    const path = fill(p, values, where);
    if (!isAbsolute(path) && !/^[A-Za-z]:\\/.test(path)) throw new Error(`${where}: file path must be absolute (start with {profileDir}): ${p}`);
    return { path, contents: fill(c, values, where) };
  });
  return { name: app.name, adapter: info.name, gui: !!a.gui, argv: [...argv, ...input.passthrough], env, files, profileDir };
}

/** Writes a plan's files, owner-only. */
export function writePlanFiles(plan: LaunchPlan): void {
  mkdirSync(plan.profileDir, { recursive: true, mode: 0o700 });
  for (const f of plan.files) {
    mkdirSync(dirname(f.path), { recursive: true, mode: 0o700 });
    writeFileSync(f.path, f.contents, { mode: 0o600 });
  }
}

/** A starting point for a new adapter file. */
export function adapterTemplate(kind: 'gui' | 'cli'): Adapter {
  return kind === 'gui'
    ? {
        description: 'My browser through the vpnhop port',
        gui: true,
        command: { darwin: ['/Applications/{app}.app/Contents/MacOS/{app}'], linux: ['{linuxCommand}'] },
        args: ['--user-data-dir={profileDir}', '--proxy-server=socks5://{host}:{port}'],
        vars: { app: 'My Browser', linuxCommand: 'my-browser' },
      }
    : {
        description: 'My tool through the vpnhop port',
        command: ['my-tool'],
        args: ['--proxy', '{socksh}'],
        env: { HTTPS_PROXY: '{http}' },
      };
}

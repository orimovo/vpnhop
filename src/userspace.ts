/**
 * The no-Docker runtime for browser mode: the VPN runs as an ordinary user process with its own
 * userspace network stack and offers SOCKS5 on a loopback port, so nothing on the host changes.
 * WireGuard uses wireproxy; OpenConnect (AnyConnect, GlobalProtect, ...) uses openconnect with
 * ocproxy. Neither needs root.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import type { Profile } from './config.ts';
import type { Staged } from './stage.ts';

export type UserspaceTunnel = { port: number; child: ChildProcess; stop: () => void };

const INSTALL_HINT: Record<string, string> = {
  wireproxy: 'brew install wireproxy, or https://github.com/whyvl/wireproxy/releases',
  openconnect: 'brew install openconnect, or your package manager',
  ocproxy: 'brew install ocproxy, or https://github.com/cernekee/ocproxy',
};

export const isUserspace = (p: Profile) => 'runtime' in p && p.runtime === 'userspace';

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, child: ChildProcess, seconds: number, log: () => string): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) throw new Error(`The VPN client exited before connecting:\n${log()}`);
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => resolve(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 300));
  }
  child.kill();
  throw new Error(`The VPN client didn't connect within ${seconds}s:\n${log()}`);
}

const entry = (staged: Staged, name: string) => {
  const e = staged.entries.find((x) => x.name === name);
  return e && 'data' in e && e.data !== undefined ? e.data.toString() : undefined;
};

/** wireproxy config: the profile's wg-quick file plus a SOCKS5 listener. */
export function wireproxyConfig(wgConf: string, port: number): string {
  return `${wgConf.trimEnd()}\n\n[Socks5]\nBindAddress = 127.0.0.1:${port}\n`;
}

/** openconnect arguments for the staged profile, with container paths moved to `dir`. */
export function openconnectArgs(staged: Staged, dir: string, port: number): { args: string[]; password?: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const args = (entry(staged, 'vpn/args') ?? '').split('\n').filter(Boolean).map((a) => {
    if (a === '--token-secret=@/vpn/totp') {
      files.totp = entry(staged, 'vpn/totp') ?? '';
      return `--token-secret=@${join(dir, 'totp')}`;
    }
    return a;
  });
  const server = entry(staged, 'vpn/server')!;
  const password = entry(staged, 'vpn/password')?.replace(/\n$/, '');
  return {
    args: [...args, '--script-tun', '--script', `ocproxy -D ${port} -k 30`, '--non-inter', ...(password !== undefined ? ['--passwd-on-stdin'] : []), server],
    ...(password !== undefined ? { password } : {}),
    files,
  };
}

/**
 * Starts the profile's VPN in userspace and resolves once its SOCKS5 port answers. Secrets go to
 * owner-only files in a private folder that is removed as soon as the client has read them.
 */
export async function startUserspace(profile: Profile, staged: Staged, runDir: string, timeoutSeconds: number, log: (s: string) => void): Promise<UserspaceTunnel> {
  const port = await freePort();
  const dir = join(runDir, `us-${randomBytes(6).toString('hex')}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let out = '';
  const keep = (d: Buffer) => {
    out = (out + d.toString()).slice(-4000);
  };
  const tail = () => {
    let t = out;
    for (const secret of Object.values(staged.secrets)) if (secret.length >= 4) t = t.split(secret).join('[redacted]');
    return t.trim().split('\n').slice(-12).join('\n');
  };
  const spawnClient = (cmd: string, args: string[]) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    return child;
  };
  const missing = (cmd: string) => (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`${cmd} isn't installed. Userspace mode needs it: ${INSTALL_HINT[cmd]}`);
    throw error;
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    let child: ChildProcess;
    if (profile.type === 'wireguard') {
      const conf = entry(staged, 'vpn/wg0.conf');
      if (!conf) throw new Error('wireguard profile has no config');
      const file = join(dir, 'wireproxy.conf');
      writeFileSync(file, wireproxyConfig(conf, port), { mode: 0o600 });
      child = spawnClient('wireproxy', ['-c', file]);
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', (e) => reject(missing('wireproxy')(e as NodeJS.ErrnoException)));
      }).catch((e) => Promise.reject(e));
    } else if (profile.type === 'openconnect') {
      const { args, password, files } = openconnectArgs(staged, dir, port);
      for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data, { mode: 0o600 });
      child = spawnClient('openconnect', args);
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', (e) => reject(missing('openconnect')(e as NodeJS.ErrnoException)));
      });
      child.stdin!.end(password !== undefined ? `${password}\n` : undefined);
      if (/ocproxy/.test(args.join(' '))) {
        // openconnect runs ocproxy itself; check it exists so the error is clear.
        const which = spawn(process.platform === 'win32' ? 'where' : 'which', ['ocproxy'], { stdio: 'ignore' });
        const code = await new Promise<number | null>((r) => which.once('close', r).once('error', () => r(1)));
        if (code !== 0) {
          child.kill();
          throw new Error(`ocproxy isn't installed. Userspace OpenConnect needs it: ${INSTALL_HINT.ocproxy}`);
        }
      }
    } else {
      throw new Error(`${profile.type} has no userspace runtime; only wireguard and openconnect profiles do`);
    }
    await waitForPort(port, child, timeoutSeconds, tail);
    cleanup();
    child.on('exit', (code, sig) => log(`userspace VPN client exited (${sig ?? code}): ${tail()}`));
    return {
      port,
      child,
      stop: () => {
        child.kill('SIGTERM');
        cleanup();
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

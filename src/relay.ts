import net from 'node:net';
import { hostAllowed } from './hosts.ts';

/** Where the relay sends traffic: the tunnel's SOCKS5 port inside its container. */
export type Upstream = { socksHost: string; socksPort: number; allowHosts?: string[]; route: 'split' | 'all' };

export type RelayOptions = {
  port: number;
  host?: string;
  upstream: () => Upstream;
  /** Called once when the tunnel's port refuses a connection (the container restarted); then the dial is retried. */
  refresh?: () => Promise<void>;
  /** Dials a host directly from this machine (split routing). Replaceable in tests. */
  dialDirect?: (host: string, port: number) => Promise<net.Socket>;
  log?: (line: string) => void;
};

export type Relay = {
  port: number;
  /** Connections open right now. */
  active: () => number;
  /** When a connection last opened or closed (ms since epoch). */
  lastActivity: () => number;
  /** Connections since start, by path. */
  counts: () => { tunnel: number; direct: number; refused: number };
  close: () => Promise<void>;
};

const TIMEOUT_MS = 20_000;
const MAX_HEAD = 64 * 1024;

class RefusedError extends Error {}
class SocksReplyError extends Error {
  code: number;
  constructor(code: number) {
    super(`the tunnel's SOCKS server answered ${code}`);
    this.code = code;
  }
}

/** Reads a socket in exact-sized pieces during a handshake, then hands it over for piping. */
class Reader {
  #buf = Buffer.alloc(0);
  #ended = false;
  #wake: (() => void) | undefined;
  readonly #sock: net.Socket;
  readonly #onData = (d: Buffer) => {
    this.#buf = Buffer.concat([this.#buf, d]);
    this.#wake?.();
  };
  readonly #onEnd = () => {
    this.#ended = true;
    this.#wake?.();
  };

  constructor(sock: net.Socket) {
    this.#sock = sock;
    sock.on('data', this.#onData).on('end', this.#onEnd).on('close', this.#onEnd).on('error', this.#onEnd);
  }

  async #more(): Promise<void> {
    if (this.#ended) throw new Error('connection closed during handshake');
    await new Promise<void>((resolve) => (this.#wake = resolve));
    this.#wake = undefined;
  }

  async read(n: number): Promise<Buffer> {
    while (this.#buf.length < n) await this.#more();
    const out = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return out;
  }

  async peek(): Promise<number> {
    while (!this.#buf.length) await this.#more();
    return this.#buf[0]!;
  }

  async until(sep: string, max: number): Promise<Buffer> {
    for (;;) {
      const i = this.#buf.indexOf(sep);
      if (i >= 0) return this.read(i + sep.length);
      if (this.#buf.length > max) throw new Error('request head too large');
      await this.#more();
    }
  }

  /** Stops reading and returns what was buffered beyond the handshake. */
  detach(): Buffer {
    this.#sock.pause();
    this.#sock.off('data', this.#onData).off('end', this.#onEnd).off('close', this.#onEnd).off('error', this.#onEnd);
    return this.#buf;
  }
}

function dial(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    s.setTimeout(TIMEOUT_MS, () => s.destroy(new Error(`connecting to ${host}:${port} timed out`)));
    s.once('connect', () => {
      s.setTimeout(0);
      s.off('error', reject);
      resolve(s);
    });
    s.once('error', reject);
  });
}

/** SOCKS5 address field for a host: IPv4, IPv6 or a name the tunnel resolves (socks5h). */
function socksAddress(host: string): Buffer {
  if (net.isIPv4(host)) return Buffer.from([1, ...host.split('.').map(Number)]);
  if (net.isIPv6(host)) {
    const full = expandIPv6(host);
    return Buffer.concat([Buffer.from([4]), Buffer.from(full.flatMap((h) => [h >> 8, h & 0xff]))]);
  }
  const name = Buffer.from(host, 'utf8');
  if (name.length > 255) throw new Error('host name too long');
  return Buffer.concat([Buffer.from([3, name.length]), name]);
}

function expandIPv6(ip: string): number[] {
  const [head, tail = ''] = ip.split('::');
  const parse = (s: string) => (s ? s.split(':').map((h) => parseInt(h, 16)) : []);
  const a = parse(head!);
  const b = ip.includes('::') ? parse(tail) : [];
  return [...a, ...Array(8 - a.length - b.length).fill(0), ...b];
}

async function readSocksAddress(r: Reader): Promise<string> {
  const atyp = (await r.read(1))[0];
  if (atyp === 1) return [...(await r.read(4))].join('.');
  if (atyp === 3) return (await r.read((await r.read(1))[0]!)).toString('utf8');
  if (atyp === 4) {
    const b = await r.read(16);
    return Array.from({ length: 8 }, (_, i) => b.readUInt16BE(i * 2).toString(16)).join(':');
  }
  throw new Error(`unknown SOCKS address type ${atyp}`);
}

/** Opens host:port through a SOCKS5 server (no auth), as socks5h: names are resolved inside the tunnel.
 * The socket comes back paused, with any bytes read past the handshake in `rest`. */
export async function socksConnect(proxyHost: string, proxyPort: number, host: string, port: number): Promise<{ socket: net.Socket; rest: Buffer }> {
  const s = await dial(proxyHost, proxyPort);
  const r = new Reader(s);
  try {
    s.write(Buffer.from([5, 1, 0]));
    const hello = await r.read(2);
    if (hello[0] !== 5 || hello[1] !== 0) throw new Error('the tunnel SOCKS server wants authentication');
    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(port);
    s.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(host), portBytes]));
    const head = await r.read(3);
    if (head[1] !== 0) throw new SocksReplyError(head[1]!);
    await readSocksAddress(r);
    await r.read(2);
    return { socket: s, rest: r.detach() };
  } catch (error) {
    r.detach();
    s.destroy();
    throw error;
  }
}

function pipeBoth(a: net.Socket, b: net.Socket, aRest: Buffer, bRest: Buffer): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      a.destroy();
      b.destroy();
      resolve();
    };
    for (const s of [a, b]) s.on('error', end).on('close', end);
    if (aRest.length) b.write(aRest);
    if (bRest.length) a.write(bRest);
    a.pipe(b);
    b.pipe(a);
  });
}

/**
 * A local proxy on one fixed port that speaks SOCKS5 and HTTP (CONNECT and absolute-form requests).
 * Hosts in the VPN profile's allowHosts go through the tunnel's SOCKS port; the rest go direct
 * (route "split") or are refused (route "all").
 */
export function startRelay(opts: RelayOptions): Promise<Relay> {
  const log = opts.log ?? (() => {});
  const direct = opts.dialDirect ?? dial;
  let active = 0;
  let last = Date.now();
  const counts = { tunnel: 0, direct: 0, refused: 0 };

  const open = async (host: string, port: number): Promise<{ socket: net.Socket; rest: Buffer; via: 'tunnel' | 'direct' }> => {
    const up = opts.upstream();
    if (!hostAllowed(host, up.allowHosts)) {
      if (up.route === 'all') {
        counts.refused++;
        throw new RefusedError(`${host} is not in allowHosts`);
      }
      counts.direct++;
      return { socket: await direct(host, port), rest: Buffer.alloc(0), via: 'direct' };
    }
    counts.tunnel++;
    try {
      return { ...(await socksConnect(up.socksHost, up.socksPort, host, port)), via: 'tunnel' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED' || !opts.refresh) throw error;
      await opts.refresh();
      const again = opts.upstream();
      return { ...(await socksConnect(again.socksHost, again.socksPort, host, port)), via: 'tunnel' };
    }
  };

  const socks = async (client: net.Socket, r: Reader) => {
    const [, n] = await r.read(2);
    await r.read(n!);
    client.write(Buffer.from([5, 0]));
    const [, cmd] = await r.read(3);
    const host = await readSocksAddress(r);
    const port = (await r.read(2)).readUInt16BE();
    const reply = (code: number) => client.write(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
    if (cmd !== 1) {
      reply(7);
      return client.end();
    }
    let remote;
    try {
      remote = await open(host, port);
    } catch (error) {
      reply(error instanceof RefusedError ? 2 : error instanceof SocksReplyError ? error.code : 5);
      log(`${host}:${port} failed: ${(error as Error).message}`);
      return client.end();
    }
    reply(0);
    await pipeBoth(client, remote.socket, r.detach(), remote.rest);
  };

  const http = async (client: net.Socket, r: Reader) => {
    const head = (await r.until('\r\n\r\n', MAX_HEAD)).toString('latin1');
    const [requestLine = '', ...headers] = head.split('\r\n').slice(0, -2);
    const [method = '', target = '', version = 'HTTP/1.1'] = requestLine.split(' ');
    const fail = (status: string) => client.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    let host: string;
    let port: number;
    let forward: string | undefined;
    if (method.toUpperCase() === 'CONNECT') {
      const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(target);
      if (!m) return fail('400 Bad Request');
      host = m[1]!;
      port = Number(m[2]);
    } else {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        return fail('400 Bad Request');
      }
      if (url.protocol !== 'http:') return fail('400 Bad Request');
      host = url.hostname.replace(/^\[|\]$/g, '');
      port = Number(url.port || 80);
      const kept = headers.filter((h) => !/^(proxy-connection|proxy-authorization|connection|keep-alive):/i.test(h));
      forward = [`${method} ${url.pathname}${url.search} ${version}`, ...kept, 'Connection: close', '', ''].join('\r\n');
    }
    let remote;
    try {
      remote = await open(host, port);
    } catch (error) {
      log(`${host}:${port} failed: ${(error as Error).message}`);
      return fail(error instanceof RefusedError ? '403 Forbidden' : '502 Bad Gateway');
    }
    if (forward === undefined) client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    else remote.socket.write(forward, 'latin1');
    await pipeBoth(client, remote.socket, r.detach(), remote.rest);
  };

  const clients = new Set<net.Socket>();
  const server = net.createServer((client) => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    active++;
    last = Date.now();
    client.setTimeout(TIMEOUT_MS, () => client.destroy());
    const r = new Reader(client);
    (async () => {
      const first = await r.peek();
      client.setTimeout(0);
      if (first === 5) await socks(client, r);
      else await http(client, r);
    })()
      .catch((error: Error) => {
        log(`connection failed: ${error.message}`);
        client.destroy();
      })
      .finally(() => {
        active--;
        last = Date.now();
      });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host ?? '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address() as net.AddressInfo;
      resolve({
        port: address.port,
        active: () => active,
        lastActivity: () => last,
        counts: () => ({ ...counts }),
        close: () =>
          new Promise((done) => {
            server.close(() => done());
            for (const c of clients) c.destroy();
          }),
      });
    });
  });
}

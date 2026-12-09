import assert from 'node:assert/strict';
import net from 'node:net';
import { after, test } from 'node:test';
import { socksConnect, startRelay, type Relay } from '../src/relay.ts';

const opened: { close: () => unknown }[] = [];
after(async () => {
  for (const o of opened) await o.close();
});

/** A server that greets with its name, then echoes; or answers one HTTP request with its request line. */
async function target(name: string): Promise<number> {
  const server = net.createServer((s) => {
    s.once('data', (d) => {
      const text = d.toString('latin1');
      if (/^[A-Z]+ \S+ HTTP\/1\.[01]\r\n/.test(text)) return s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${text.split('\r\n')[0]!.length}\r\n\r\n${text.split('\r\n')[0]}`);
      s.write(`${name}:${text}`);
      s.pipe(s);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  opened.push({ close: () => new Promise((r) => server.close(r)) });
  return (server.address() as net.AddressInfo).port;
}

const dialTo = (port: number, hits: string[]) => (host: string) =>
  new Promise<net.Socket>((resolve, reject) => {
    hits.push(host);
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });

async function setup(route: 'split' | 'all' = 'split') {
  const tunnelHits: string[] = [];
  const directHits: string[] = [];
  const tunnelPort = await target('tunnel');
  const directPort = await target('direct');
  // Stands in for the container's dante: a relay whose every destination goes "direct" to the tunnel target.
  const fakeTunnel = await startRelay({ port: 0, upstream: () => ({ socksHost: '127.0.0.1', socksPort: 1, allowHosts: [], route: 'split' }), dialDirect: dialTo(tunnelPort, tunnelHits) });
  const relay = await startRelay({
    port: 0,
    upstream: () => ({ socksHost: '127.0.0.1', socksPort: fakeTunnel.port, allowHosts: ['*.internal', '10.0.0.0/8'], route }),
    dialDirect: dialTo(directPort, directHits),
  });
  opened.push(fakeTunnel, relay);
  return { relay, tunnelHits, directHits };
}

const talk = (s: net.Socket, say: string, rest: Buffer = Buffer.alloc(0)) =>
  new Promise<string>((resolve) => {
    let got = rest.toString();
    s.on('data', (d) => {
      got += d.toString();
      if (got.length >= say.length + 4) resolve(got);
    });
    s.resume();
    s.write(say);
  });

test('SOCKS5: allowHosts go through the tunnel by name, the rest go direct', async () => {
  const { relay, tunnelHits, directHits } = await setup();
  const a = await socksConnect('127.0.0.1', relay.port, 'wiki.internal', 443);
  assert.match(await talk(a.socket, 'ping', a.rest), /^tunnel:ping/);
  a.socket.destroy();
  const b = await socksConnect('127.0.0.1', relay.port, 'example.com', 443);
  assert.match(await talk(b.socket, 'ping', b.rest), /^direct:ping/);
  b.socket.destroy();
  const c = await socksConnect('127.0.0.1', relay.port, '10.1.2.3', 22);
  assert.match(await talk(c.socket, 'ping', c.rest), /^tunnel:ping/);
  c.socket.destroy();
  assert.deepEqual(tunnelHits, ['wiki.internal', '10.1.2.3']);
  assert.deepEqual(directHits, ['example.com']);
  assert.deepEqual(relay.counts(), { tunnel: 2, direct: 1, refused: 0 });
});

test('route "all" refuses hosts outside allowHosts', async () => {
  const { relay, directHits } = await setup('all');
  await assert.rejects(socksConnect('127.0.0.1', relay.port, 'example.com', 443), /answered 2/);
  const s = net.connect(relay.port, '127.0.0.1');
  const reply = await new Promise<string>((r) => {
    s.on('data', (d) => r(d.toString()));
    s.write('CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
  });
  assert.match(reply, /^HTTP\/1\.1 403/);
  s.destroy();
  assert.deepEqual(directHits, []);
});

async function httpOnce(relay: Relay, head: string): Promise<string> {
  const s = net.connect(relay.port, '127.0.0.1');
  let got = '';
  s.on('data', (d) => (got += d.toString()));
  s.write(head);
  await new Promise((r) => s.on('close', r));
  return got;
}

test('HTTP CONNECT tunnels, and absolute-form requests are rewritten', async () => {
  const { relay } = await setup();
  const s = net.connect(relay.port, '127.0.0.1');
  const established = await new Promise<string>((r) => {
    s.once('data', (d) => r(d.toString()));
    s.write('CONNECT git.internal:443 HTTP/1.1\r\nHost: git.internal:443\r\n\r\n');
  });
  assert.equal(established, 'HTTP/1.1 200 Connection Established\r\n\r\n');
  assert.match(await talk(s, 'hello'), /^tunnel:hello/);
  s.destroy();
  const page = await httpOnce(relay, 'GET http://api.internal/v1/health?x=1 HTTP/1.1\r\nHost: api.internal\r\nProxy-Connection: keep-alive\r\n\r\n');
  assert.match(page, /GET \/v1\/health\?x=1 HTTP\/1\.1$/);
});

test('tracks open connections and activity', async () => {
  const { relay } = await setup();
  const before = relay.lastActivity();
  const a = await socksConnect('127.0.0.1', relay.port, 'wiki.internal', 80);
  assert.equal(relay.active(), 1);
  a.socket.destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(relay.active(), 0);
  assert.ok(relay.lastActivity() >= before);
});

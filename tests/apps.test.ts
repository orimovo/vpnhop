import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fill, loadAdapters, planLaunch, resolveApp } from '../src/apps.ts';
import { parseConfig } from '../src/config.ts';

const dir = mkdtempSync(join(tmpdir(), 'vpnhop-apps-'));
const config = (extra: object = {}) =>
  parseConfig(JSON.stringify({ profiles: { aws: { type: 'openvpn', config: 'a.ovpn' } }, ...extra }), join(dir, 'config.json'));
const env = { XDG_DATA_HOME: join(dir, 'data'), PATH: '/usr/bin:/bin' };
const plan = (cfg: ReturnType<typeof config>, name: string, passthrough: string[] = [], platform: NodeJS.Platform = 'darwin') =>
  planLaunch({ app: resolveApp(cfg, name, env), adapters: loadAdapters(cfg), vpn: 'aws', host: '127.0.0.1', port: 1080, passthrough, platform, vpnhopCommand: "'/bin/vpnhop'", env });

test('fill replaces placeholders, keeps {{ }} literal and names unknown ones', () => {
  assert.equal(fill('{a}:{{b}}', { a: '1' }, 'x'), '1:{b}');
  assert.throws(() => fill('{nope}', { a: '1' }, 'adapter "x"'), /unknown placeholder \{nope\}.*Known: a/);
});

test('chrome: own profile, SOCKS5 with remote DNS, per platform', () => {
  const p = plan(config(), 'chrome');
  assert.equal(p.gui, true);
  assert.equal(p.argv[0], '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  assert.ok(p.argv.includes(`--user-data-dir=${join(dir, 'data', 'vpnhop', 'apps', 'chrome')}`));
  assert.ok(p.argv.includes('--proxy-server=socks5://127.0.0.1:1080'));
  assert.ok(p.argv.includes('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'));
  assert.equal(plan(config(), 'brave', [], 'linux').argv[0], 'brave-browser');
});

test('firefox writes a user.js into its profile', () => {
  const p = plan(config(), 'firefox');
  assert.equal(p.files.length, 1);
  assert.match(p.files[0]!.path, /apps\/firefox\/user\.js$/);
  assert.match(p.files[0]!.contents, /"network\.proxy\.socks_port", 1080\);/);
  assert.match(p.files[0]!.contents, /socks_remote_dns", true/);
});

test('any command on PATH runs with proxy variables and passes args through', () => {
  const p = plan(config(), 'ls', ['-la']);
  assert.deepEqual(p.argv, ['ls', '-la']);
  assert.equal(p.env.ALL_PROXY, 'socks5h://127.0.0.1:1080');
  assert.equal(p.env.HTTPS_PROXY, 'http://127.0.0.1:1080');
  assert.equal(p.gui, false);
  assert.throws(() => resolveApp(config(), 'definitely-not-a-command', env), /No app profile, known app or command/);
});

test('ssh gets a ProxyCommand through vpnhop pipe', () => {
  const p = plan(config(), 'ssh', ['bastion.internal']);
  assert.deepEqual(p.argv, ['ssh', '-o', "ProxyCommand='/bin/vpnhop' pipe --proxy 127.0.0.1:1080 %h %p", 'bastion.internal']);
});

test('app profiles set vars, command and shared profiles', () => {
  const cfg = config({
    apps: {
      'work-edge': { adapter: 'chromium', vpn: 'aws', vars: { app: 'Microsoft Edge' } },
      kube: { adapter: 'env', command: ['kubectl', '--context', 'prod'] },
      shared: { adapter: 'chromium', isolated: false },
    },
  });
  assert.equal(plan(cfg, 'work-edge').argv[0], '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  assert.deepEqual(plan(cfg, 'kube', ['get', 'pods']).argv, ['kubectl', '--context', 'prod', 'get', 'pods']);
  assert.match(plan(cfg, 'shared').profileDir, /chromium-shared$/);
});

test('your own adapter files are loaded, validated and can replace a built-in', () => {
  const adapters = join(dir, 'adapters');
  mkdirSync(adapters, { recursive: true });
  writeFileSync(
    join(adapters, 'psql.json'),
    JSON.stringify({ description: 'psql via PGSSL', command: ['psql'], env: { PGPROXY: '{socksh}', NOTE: '{greeting}' }, vars: { greeting: 'hi' } })
  );
  const cfg = config({ apps: { db: { adapter: 'psql', vars: { greeting: 'hello' } } } });
  const p = plan(cfg, 'db', ['-h', 'db.internal']);
  assert.deepEqual(p.argv, ['psql', '-h', 'db.internal']);
  assert.deepEqual(p.env, { PGPROXY: 'socks5h://127.0.0.1:1080', NOTE: 'hello' });
  assert.equal(loadAdapters(cfg).get('psql')!.source, join(adapters, 'psql.json'));

  writeFileSync(join(adapters, 'env.json'), JSON.stringify({ description: 'only ALL_PROXY', env: { ALL_PROXY: '{socksh}' } }));
  assert.deepEqual(plan(cfg, 'ls').env, { ALL_PROXY: 'socks5h://127.0.0.1:1080' });

  writeFileSync(join(adapters, 'bad.json'), JSON.stringify({ comand: ['typo'] }));
  assert.throws(() => loadAdapters(cfg), /bad\.json is invalid/);
});

test('config accepts browserMode and apps, and rejects unknown keys', () => {
  const cfg = config({ browserMode: { port: 1090, defaultVpn: 'aws', route: 'all', idleMinutes: 10, stopWhenAppsClose: false } });
  assert.equal(cfg.browserMode.port, 1090);
  assert.deepEqual(cfg.apps, {});
  assert.throws(() => config({ browserMode: { port: 80 } }));
  assert.throws(() => config({ apps: { x: { adapter: 'env', bogus: 1 } } }));
});

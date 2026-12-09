import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadAdapters, planLaunch, resolveApp } from '../src/apps.ts';
import { parseConfig } from '../src/config.ts';
import { networkFingerprint, parseLsof, parseNetstat, parseSs, selfShell, sleptBetween, stateDir } from '../src/exposure.ts';
import { installerFor } from '../src/update-check.ts';
import { openconnectArgs, wireproxyConfig } from '../src/userspace.ts';

test('lsof: processes connected to the port, relay excluded', () => {
  const text = ['p100', 'ccurl', 'n127.0.0.1:50000->127.0.0.1:1080', 'n127.0.0.1:50001->127.0.0.1:1080', 'p200', 'cGoogle Chrome', 'n[::1]:5->[::1]:1080', 'p300', 'cnode', 'n127.0.0.1:1080->127.0.0.1:50000', 'p400', 'cother', 'n127.0.0.1:1->127.0.0.1:10800'].join('\n');
  assert.deepEqual(parseLsof(text, 1080, 300), [
    { pid: 100, command: 'curl', connections: 2 },
    { pid: 200, command: 'Google Chrome', connections: 1 },
  ]);
});

test('ss: peer is the port', () => {
  const text = [
    '0 0 127.0.0.1:50000 127.0.0.1:1080 users:(("curl",pid=100,fd=3))',
    '0 0 127.0.0.1:1080 127.0.0.1:50000 users:(("node",pid=300,fd=20))',
    '0 0 10.0.0.2:22 10.0.0.9:1080 users:(("sshd",pid=9,fd=3))',
  ].join('\n');
  assert.deepEqual(parseSs(text, 1080, 300), [{ pid: 100, command: 'curl', connections: 1 }]);
});

test('netstat (Windows): established connections to the port', () => {
  const text = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    127.0.0.1:50000        127.0.0.1:1080         ESTABLISHED     4100',
    '  TCP    127.0.0.1:50001        127.0.0.1:1080         TIME_WAIT       4100',
    '  TCP    127.0.0.1:1080         127.0.0.1:50000        ESTABLISHED     300',
  ].join('\r\n');
  assert.deepEqual(parseNetstat(text, 1080, 300), [{ pid: 4100, command: 'pid 4100', connections: 1 }]);
});

test('sleep and network change detection', () => {
  assert.equal(sleptBetween(0, 5_000, 5_000), false);
  assert.equal(sleptBetween(0, 31_000, 5_000), true);
  const a = { en0: [{ address: '10.0.0.2', internal: false }], lo0: [{ address: '127.0.0.1', internal: true }] } as never;
  const b = { en0: [{ address: '192.168.1.4', internal: false }] } as never;
  assert.equal(networkFingerprint(a), 'en0=10.0.0.2');
  assert.notEqual(networkFingerprint(a), networkFingerprint(b));
});

test('Windows paths and quoting', () => {
  assert.match(stateDir({ LOCALAPPDATA: 'C:\\Users\\k\\AppData\\Local' }, 'win32'), /^C:\\Users\\k\\AppData\\Local.vpnhop.state.exposed$/);
  assert.equal(selfShell({ VPNHOP_LAUNCHER: 'C:\\Program Files\\vpnhop.cmd' }, 'win32'), '"C:\\Program Files\\vpnhop.cmd"');
  assert.equal(selfShell({ VPNHOP_LAUNCHER: "/it's/vpnhop" }, 'darwin'), `'/it'\\''s/vpnhop'`);
  const w = installerFor('win32');
  assert.equal(w.name, 'install.ps1');
  assert.deepEqual(w.args('x.ps1', 'v1.0.0').slice(-3), ['x.ps1', '-Ref', 'v1.0.0']);
  assert.equal(installerFor('darwin').command, 'bash');
});

test('Windows launch plan uses the Windows browser path', () => {
  const cfg = parseConfig(JSON.stringify({ profiles: { aws: { type: 'openvpn', config: 'a.ovpn' } } }), '/tmp/vpnhop-platform/config.json');
  const env = { LOCALAPPDATA: 'C:\\Users\\k\\AppData\\Local', PATH: '' };
  const p = planLaunch({ app: resolveApp(cfg, 'edge', env), adapters: loadAdapters(cfg), vpn: 'aws', host: '127.0.0.1', port: 1080, passthrough: [], platform: 'win32', vpnhopCommand: 'vpnhop', env });
  assert.equal(p.argv[0], 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
  assert.ok(p.profileDir.startsWith('C:\\Users\\k\\AppData\\Local'));
});

test('userspace: wireproxy gets a SOCKS listener, openconnect gets ocproxy', () => {
  assert.equal(wireproxyConfig('[Interface]\nPrivateKey = x\n\n', 41000), '[Interface]\nPrivateKey = x\n\n[Socks5]\nBindAddress = 127.0.0.1:41000\n');
  const staged = {
    entries: [
      { name: 'vpn/args', data: '--protocol=gp\n--token-secret=@/vpn/totp\n' },
      { name: 'vpn/totp', data: 'base32:ABC' },
      { name: 'vpn/server', data: 'vpn.example.com' },
      { name: 'vpn/password', data: 'pw\n' },
    ],
    secrets: {},
    dockerArgs: [],
  };
  const r = openconnectArgs(staged, '/run/x', 41001);
  assert.deepEqual(r.args, ['--protocol=gp', '--token-secret=@/run/x/totp', '--script-tun', '--script', 'ocproxy -D 41001 -k 30', '--non-inter', '--passwd-on-stdin', 'vpn.example.com']);
  assert.equal(r.password, 'pw');
  assert.deepEqual(r.files, { totp: 'base32:ABC' });
  assert.ok(!r.args.some((a) => a.includes('pw')), 'the password never goes on the command line');
});

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatDuration, listExposures, parseDuration, readExposure, stopReason, updateExposure, writeExposure, type Exposure } from '../src/exposure.ts';

test('durations', () => {
  assert.equal(parseDuration('2h'), 7_200_000);
  assert.equal(parseDuration('1h30m'), 5_400_000);
  assert.equal(parseDuration('45s'), 45_000);
  assert.throws(() => parseDuration('soon'));
  assert.throws(() => parseDuration(''));
  assert.equal(formatDuration(5_400_000), '1h30m');
  assert.equal(formatDuration(720_000), '12m');
});

const base = { idleMinutes: 30, stopWhenAppsClose: true, apps: [] as Exposure['apps'] };
const app = (pid: number) => ({ name: 'chrome', label: 'Google Chrome', pid, gui: true, startedAt: '' });
const now = Date.parse('2026-12-09T14:00:00Z');
const quiet = { active: 0, lastActivity: now, appsEverTracked: false };

test('auto-off: time limit, apps closed, idle', () => {
  assert.equal(stopReason({ ...base, until: '2026-12-09T13:59:00Z' }, now, quiet), 'time limit reached');
  assert.equal(stopReason(base, now, quiet), undefined);
  assert.equal(stopReason(base, now + 30 * 60_000, quiet), 'idle for 30m');
  assert.equal(stopReason(base, now + 30 * 60_000, { ...quiet, active: 1 }), undefined, 'open connections are not idle');
  const isAlive = (pid: number) => pid === 1;
  assert.equal(stopReason({ ...base, apps: [app(1)] }, now + 60 * 60_000, quiet, isAlive), undefined, 'a running app keeps it up');
  assert.equal(stopReason({ ...base, apps: [app(2)] }, now, { ...quiet, appsEverTracked: true }, isAlive), 'the apps it was opened for have closed');
  assert.equal(stopReason({ ...base, stopWhenAppsClose: false, apps: [app(2)] }, now, { ...quiet, appsEverTracked: true }, isAlive), undefined, '--keep');
});

test('state files: dead relays are cleaned up, apps pruned on update', () => {
  const env = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), 'vpnhop-state-')) };
  const e: Exposure = { vpn: 'aws', port: 1080, pid: process.pid, route: 'split', startedAt: new Date().toISOString(), idleMinutes: 30, stopWhenAppsClose: true, startedBy: 'expose', apps: [app(999_999)] };
  writeExposure(e, env);
  writeExposure({ ...e, port: 1081, pid: 999_998 }, env);
  assert.deepEqual(listExposures(env).map((x) => x.port), [1080]);
  assert.equal(readExposure(1081, env), undefined);
  updateExposure(1080, (x) => x.apps.push(app(process.pid)), env);
  assert.deepEqual(readExposure(1080, env)!.apps.map((a) => a.pid), [process.pid]);
});

import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { DshCompatError } from './errors';
import { resolveDshRuntimePaths, type DshRuntimePaths } from './runtimePaths';
import {
  DshRuntimeSupervisor,
  parseDshWebReadyUrl,
  redactSecrets,
} from './runtimeSupervisor';

const tempDirs: string[] = [];
const supervisors: DshRuntimeSupervisor[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-dsh-compat-supervisor-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeRuntime(): DshRuntimePaths {
  const paths = resolveDshRuntimePaths({
    dataRoot: makeTempDir(),
    profileName: 'liri-test',
  });
  paths.nodeBin = process.execPath;
  mkdirSync(dirname(paths.dshBin), { recursive: true });
  copyFileSync(
    join(import.meta.dir, '..', '..', 'tests', 'fixtures', 'fake-dsh-web.mjs'),
    paths.dshBin
  );
  return paths;
}

function track(supervisor: DshRuntimeSupervisor): DshRuntimeSupervisor {
  supervisors.push(supervisor);
  return supervisor;
}

afterEach(async () => {
  while (supervisors.length > 0) {
    const supervisor = supervisors.pop();
    if (supervisor) await supervisor.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtimeSupervisor helpers', () => {
  test('parses ready url and redacts tokens', () => {
    const line = 'dsh web: http://127.0.0.1:39123/?token=secret-token-value';
    expect(parseDshWebReadyUrl(line)).toBe(
      'http://127.0.0.1:39123/?token=secret-token-value'
    );
    expect(parseDshWebReadyUrl('noise')).toBeNull();
    expect(redactSecrets(line)).toBe(
      'dsh web: http://127.0.0.1:39123/?token=[redacted]'
    );
    expect(redactSecrets('a?x=1&token=abc&y=2 token=def')).toBe(
      'a?x=1&token=[redacted]&y=2 token=[redacted]'
    );
  });
});

describe('DshRuntimeSupervisor', () => {
  test('starts fake web runtime, exposes connect info, redacts logs, stops', async () => {
    const paths = createFakeRuntime();
    const supervisor = track(
      new DshRuntimeSupervisor({
        paths,
        startupTimeoutMs: 10000,
        env: { ...process.env, FAKE_DSH_MODE: 'serve' },
      })
    );
    const info = await supervisor.start();
    expect(info.token).toBe('test-token-abc');
    expect(info.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(supervisor.getState().status).toBe('running');

    const response = await fetch(`${info.baseUrl}/?token=${info.token}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('fake-dsh-web-ok');

    const logs = supervisor.getLogs();
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain('test-token-abc');
    expect(logs.some((entry) => entry.line.includes('token=[redacted]'))).toBe(
      true
    );
    const state = supervisor.getState();
    expect(JSON.stringify(state)).not.toContain('test-token-abc');
    expect(state.url).toContain('token=[redacted]');

    await supervisor.stop();
    expect(supervisor.getState().status).toBe('stopped');
    expect(supervisor.getConnectInfo()).toBeNull();
    await expect(fetch(`${info.baseUrl}/`)).rejects.toThrow();
  });

  test('rejects when runtime exits before ready', async () => {
    const paths = createFakeRuntime();
    const supervisor = track(
      new DshRuntimeSupervisor({
        paths,
        startupTimeoutMs: 10000,
        env: { ...process.env, FAKE_DSH_MODE: 'exit' },
      })
    );
    let caught: unknown;
    try {
      await supervisor.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('STARTUP_FAILED');
    expect(supervisor.getState().status).toBe('failed');
  });

  test('rejects on startup timeout and terminates the child', async () => {
    const paths = createFakeRuntime();
    const supervisor = track(
      new DshRuntimeSupervisor({
        paths,
        startupTimeoutMs: 400,
        env: { ...process.env, FAKE_DSH_MODE: 'hang' },
      })
    );
    let caught: unknown;
    try {
      await supervisor.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('STARTUP_TIMEOUT');
    expect(supervisor.getState().status).toBe('failed');
  });

  test('rejects with RUNTIME_MISSING when runtime files are absent', async () => {
    const paths = resolveDshRuntimePaths({
      dataRoot: makeTempDir(),
      profileName: 'liri-test',
    });
    const supervisor = track(new DshRuntimeSupervisor({ paths }));
    let caught: unknown;
    try {
      await supervisor.start();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('RUNTIME_MISSING');
    expect(supervisor.getState().status).toBe('failed');
  });
});

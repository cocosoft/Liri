import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PlatformTokenStore,
  type CommandResult,
  type CommandRunner,
} from '../src';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const tokens = {
  accessToken: 'access-token-1',
  refreshToken: 'refresh-token-1',
  tokenType: 'Bearer',
  expiresAt: 1_800_000_600_000,
  scope: 'cloud.api',
  tenantId: 'tenant-1',
};

describe('PlatformTokenStore', () => {
  it('uses secret-tool on Linux and treats missing entries as null', async () => {
    const entries = new Map<string, string>();
    const calls: Array<{ command: string; args: string[]; input?: string }> = [];
    const runner: CommandRunner = async (command, args, options) => {
      calls.push({ command, args, ...(options?.input ? { input: options.input } : {}) });
      const key = args.slice(-2).join('/');
      if (command === 'secret-tool' && args[0] === 'store') {
        entries.set(key, options?.input ?? '');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (command === 'secret-tool' && args[0] === 'lookup') {
        const value = entries.get(key);
        return value === undefined
          ? { stdout: '', stderr: '', exitCode: 1 }
          : { stdout: `${value}\n`, stderr: '', exitCode: 0 };
      }
      if (command === 'secret-tool' && args[0] === 'clear') {
        entries.delete(key);
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };
    const store = new PlatformTokenStore({
      platform: 'linux',
      service: 'openliri-test',
      runner,
    });
    expect(await store.load('account-1')).toBeNull();
    await store.save('account-1', tokens);
    expect(await store.load('account-1')).toEqual(tokens);
    const storeCall = calls.find((call) => call.args[0] === 'store');
    expect(storeCall?.command).toBe('secret-tool');
    expect(storeCall?.args).toContain('openliri-test');
    expect(storeCall?.args).toContain('account-1');
    expect(storeCall?.input).toContain('refresh-token-1');
    await store.clear('account-1');
    expect(await store.load('account-1')).toBeNull();
  });

  it('uses security on macOS and treats exit 44 as missing', async () => {
    const entries = new Map<string, string>();
    const runner: CommandRunner = async (_command, args) => {
      const account = args[args.indexOf('-a') + 1] ?? '';
      if (args[0] === 'find-generic-password') {
        const value = entries.get(account);
        return value === undefined
          ? { stdout: '', stderr: '', exitCode: 44 }
          : { stdout: `${value}\n`, stderr: '', exitCode: 0 };
      }
      if (args[0] === 'add-generic-password') {
        entries.set(account, args[args.indexOf('-w') + 1] ?? '');
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      if (args[0] === 'delete-generic-password') {
        entries.delete(account);
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };
    const store = new PlatformTokenStore({
      platform: 'darwin',
      service: 'openliri-test',
      runner,
    });
    expect(await store.load('account-2')).toBeNull();
    await store.save('account-2', tokens);
    expect(await store.load('account-2')).toEqual(tokens);
    await store.clear('account-2');
    expect(await store.load('account-2')).toBeNull();
  });

  it('stores DPAPI ciphertext on Windows without plaintext tokens in the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cloud-auth-os-store-'));
    dirs.push(dir);
    const runner: CommandRunner = async (
      _command,
      args,
      options
    ): Promise<CommandResult> => {
      const script = args[args.indexOf('-Command') + 1] ?? '';
      const input = options?.input ?? '';
      if (script.includes('ProtectedData]::Protect')) {
        return {
          stdout: Buffer.from(input, 'base64').toString('base64'),
          stderr: '',
          exitCode: 0,
        };
      }
      if (script.includes('ProtectedData]::Unprotect')) {
        return { stdout: input, stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: '', exitCode: 1 };
    };
    const store = new PlatformTokenStore({
      platform: 'win32',
      service: 'openliri-test',
      account: 'account-3',
      windowsDirectory: dir,
      runner,
    });
    expect(await store.load('ignored-key')).toBeNull();
    await store.save('ignored-key', tokens);
    const filePath = join(dir, 'openliri-test-account-3.dpapi');
    const raw = readFileSync(filePath, 'utf8');
    expect(raw).not.toContain('refresh-token-1');
    expect(raw).not.toContain('access-token-1');
    expect(await store.load('ignored-key')).toEqual(tokens);
    await store.clear('ignored-key');
    expect(await store.load('ignored-key')).toBeNull();
  });
});

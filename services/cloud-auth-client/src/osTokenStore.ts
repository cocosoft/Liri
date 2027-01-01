import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CloudTokens, CloudTokenStore } from './types';

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options?: { input?: string }
) => Promise<CommandResult>;

export interface PlatformTokenStoreOptions {
  platform?: string;
  service?: string;
  account?: string;
  runner?: CommandRunner;
  windowsDirectory?: string;
  powershellPath?: string;
}

const defaultRunner: CommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ stdout, stderr, exitCode: code ?? 1 });
    });
    child.stdin.end(options?.input ?? '');
  });

const DPAPI_PROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$plain = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$cipher = [Security.Cryptography.ProtectedData]::Protect($plain, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($cipher))
`;

const DPAPI_UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$cipher = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
$plain = [Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($plain))
`;

function sanitize(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}

function parseStoredTokens(raw: string): CloudTokens {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('invalid_token_store_entry');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('invalid_token_store_entry');
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.accessToken !== 'string' ||
    typeof record.expiresAt !== 'number'
  ) {
    throw new Error('invalid_token_store_entry');
  }
  return {
    accessToken: record.accessToken,
    refreshToken:
      typeof record.refreshToken === 'string' ? record.refreshToken : null,
    tokenType:
      typeof record.tokenType === 'string' ? record.tokenType : 'Bearer',
    expiresAt: record.expiresAt,
    scope: typeof record.scope === 'string' ? record.scope : '',
    ...(typeof record.idToken === 'string'
      ? { idToken: record.idToken }
      : {}),
    ...(typeof record.tenantId === 'string'
      ? { tenantId: record.tenantId }
      : {}),
  };
}

export class PlatformTokenStore implements CloudTokenStore {
  private readonly platform: string;
  private readonly service: string;
  private readonly accountOverride?: string;
  private readonly runner: CommandRunner;
  private readonly windowsDirectory: string;
  private readonly powershellPath: string;

  constructor(options: PlatformTokenStoreOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.service = options.service ?? 'openliri-cloud-account';
    this.accountOverride = options.account;
    this.runner = options.runner ?? defaultRunner;
    this.windowsDirectory =
      options.windowsDirectory ??
      join(
        process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
        'openliri',
        'cloud-account'
      );
    this.powershellPath = options.powershellPath ?? 'powershell.exe';
  }

  private account(key: string): string {
    return this.accountOverride ?? key;
  }

  private windowsFilePath(account: string): string {
    return join(
      this.windowsDirectory,
      `${sanitize(this.service)}-${sanitize(account)}.dpapi`
    );
  }

  private async run(
    command: string,
    args: string[],
    input?: string
  ): Promise<CommandResult> {
    return this.runner(
      command,
      args,
      input === undefined ? undefined : { input }
    );
  }

  async load(key: string): Promise<CloudTokens | null> {
    const account = this.account(key);
    if (this.platform === 'darwin') {
      const result = await this.run('security', [
        'find-generic-password',
        '-a',
        account,
        '-s',
        this.service,
        '-w',
      ]);
      if (result.exitCode !== 0) {
        if (result.exitCode === 44) return null;
        throw new Error('os_token_store_load_failed');
      }
      return parseStoredTokens(result.stdout.trim());
    }
    if (this.platform === 'win32') {
      const path = this.windowsFilePath(account);
      let ciphertext: string;
      try {
        ciphertext = (await readFile(path, 'utf8')).trim();
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          (error as { code?: string }).code === 'ENOENT'
        ) {
          return null;
        }
        throw error;
      }
      const result = await this.run(
        this.powershellPath,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          DPAPI_UNPROTECT_SCRIPT,
        ],
        ciphertext
      );
      if (result.exitCode !== 0) {
        throw new Error('os_token_store_load_failed');
      }
      const plaintext = Buffer.from(result.stdout.trim(), 'base64').toString(
        'utf8'
      );
      return parseStoredTokens(plaintext);
    }
    const result = await this.run('secret-tool', [
      'lookup',
      this.service,
      account,
    ]);
    if (result.exitCode !== 0) return null;
    return parseStoredTokens(result.stdout.trim());
  }

  async save(key: string, tokens: CloudTokens): Promise<void> {
    const account = this.account(key);
    const payload = JSON.stringify(tokens);
    if (this.platform === 'darwin') {
      const result = await this.run('security', [
        'add-generic-password',
        '-U',
        '-a',
        account,
        '-s',
        this.service,
        '-w',
        payload,
      ]);
      if (result.exitCode !== 0) {
        throw new Error('os_token_store_save_failed');
      }
      return;
    }
    if (this.platform === 'win32') {
      const path = this.windowsFilePath(account);
      await mkdir(dirname(path), { recursive: true });
      const plaintext = Buffer.from(payload, 'utf8').toString('base64');
      const result = await this.run(
        this.powershellPath,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          DPAPI_PROTECT_SCRIPT,
        ],
        plaintext
      );
      if (result.exitCode !== 0 || !result.stdout.trim()) {
        throw new Error('os_token_store_save_failed');
      }
      const tempPath = `${path}.${Date.now().toString(36)}.tmp`;
      await writeFile(tempPath, result.stdout.trim(), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(tempPath, path);
      return;
    }
    const result = await this.run(
      'secret-tool',
      ['store', '--label=openliri-cloud-account', this.service, account],
      payload
    );
    if (result.exitCode !== 0) {
      throw new Error('os_token_store_save_failed');
    }
  }

  async clear(key: string): Promise<void> {
    const account = this.account(key);
    if (this.platform === 'darwin') {
      const result = await this.run('security', [
        'delete-generic-password',
        '-a',
        account,
        '-s',
        this.service,
      ]);
      if (result.exitCode !== 0 && result.exitCode !== 44) {
        throw new Error('os_token_store_clear_failed');
      }
      return;
    }
    if (this.platform === 'win32') {
      await rm(this.windowsFilePath(account), { force: true });
      return;
    }
    const result = await this.run('secret-tool', [
      'clear',
      this.service,
      account,
    ]);
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new Error('os_token_store_clear_failed');
    }
  }
}

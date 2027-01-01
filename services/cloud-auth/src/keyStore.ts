import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { dirname } from 'node:path';
import type { StoredJwtKey } from './jwt';
import { decryptSecret, encryptSecret } from './secretBox';

export function loadOrCreateDataKey(filePath: string): Buffer {
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, 'utf8').trim();
    let key: Buffer;
    try {
      key = Buffer.from(raw, 'base64url');
    } catch {
      throw new Error('invalid_data_key_file');
    }
    if (key.length !== 32) throw new Error('invalid_data_key_file');
    return key;
  }
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tempPath, key.toString('base64url'), {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    chmodSync(tempPath, 0o600);
  } catch {
    // Windows 上 chmod 可能不生效；仍通过目录/文件权限与部署方案约束。
  }
  renameSync(tempPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // 同上。
  }
  return key;
}

export interface SigningKeyStore {
  load(): StoredJwtKey[];
  save(keys: StoredJwtKey[]): void;
}

interface StoredKeyFile {
  version: number;
  keys: StoredJwtKey[];
}

export class FileSigningKeyStore implements SigningKeyStore {
  constructor(private readonly filePath: string) {}

  load(): StoredJwtKey[] {
    if (!existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('invalid_signing_key_file');
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as Partial<StoredKeyFile>).version !== 1 ||
      !Array.isArray((parsed as Partial<StoredKeyFile>).keys)
    ) {
      throw new Error('invalid_signing_key_file');
    }
    return (parsed as StoredKeyFile).keys;
  }

  save(keys: StoredJwtKey[]): void {
    const directory = dirname(this.filePath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${randomBytes(6).toString('hex')}.tmp`;
    const payload = JSON.stringify({ version: 1, keys }, null, 2);
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Windows 上 chmod 可能不生效；仍通过目录/文件权限与部署方案约束。
    }
    renameSync(tempPath, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // 同上。
    }
  }
}

export type CommandExecutor = (
  command: string,
  args: string[],
  input?: string
) => string;

export interface CommandSigningKeyStoreOptions {
  command: string;
  args?: string[];
  timeoutMs?: number;
  maxBuffer?: number;
  executor?: CommandExecutor;
}

export class CommandSigningKeyStore implements SigningKeyStore {
  constructor(private readonly options: CommandSigningKeyStoreOptions) {}

  private execute(mode: 'load' | 'save', input?: string): string {
    const args = [...(this.options.args ?? []), mode];
    try {
      if (this.options.executor) {
        return this.options.executor(this.options.command, args, input);
      }
      return execFileSync(this.options.command, args, {
        encoding: 'utf8',
        input: input ?? '',
        timeout: this.options.timeoutMs ?? 10_000,
        maxBuffer: this.options.maxBuffer ?? 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }) as string;
    } catch {
      throw new Error('signing_key_command_failed');
    }
  }

  load(): StoredJwtKey[] {
    const stdout = this.execute('load');
    if (!stdout.trim()) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error('invalid_command_key_store_output');
    }
    let keys: unknown;
    if (Array.isArray(parsed)) {
      keys = parsed;
    } else if (
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { version?: unknown }).version === 1
    ) {
      keys = (parsed as { keys?: unknown }).keys;
    } else {
      throw new Error('invalid_command_key_store_output');
    }
    if (!Array.isArray(keys)) {
      throw new Error('invalid_command_key_store_output');
    }
    return keys as StoredJwtKey[];
  }

  save(keys: StoredJwtKey[]): void {
    this.execute('save', JSON.stringify({ version: 1, keys }));
  }
}

interface EncryptedKeyFile {
  version: 2;
  salt: string;
  data: string;
}

export class EncryptedFileSigningKeyStore implements SigningKeyStore {
  constructor(
    private readonly filePath: string,
    private readonly passphrase: string
  ) {
    if (!passphrase) {
      throw new Error('invalid_signing_key_passphrase');
    }
  }

  private deriveKey(salt: Buffer): Buffer {
    return scryptSync(this.passphrase, salt, 32);
  }

  load(): StoredJwtKey[] {
    if (!existsSync(this.filePath)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch {
      throw new Error('invalid_signing_key_file');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('invalid_signing_key_file');
    }
    const candidate = parsed as {
      version?: number;
      keys?: unknown;
      salt?: unknown;
      data?: unknown;
    };
    if (candidate.version === 1 && Array.isArray(candidate.keys)) {
      return candidate.keys as StoredJwtKey[];
    }
    if (
      candidate.version !== 2 ||
      typeof candidate.salt !== 'string' ||
      typeof candidate.data !== 'string'
    ) {
      throw new Error('invalid_signing_key_file');
    }
    let plaintext: string;
    try {
      const salt = Buffer.from(candidate.salt, 'base64url');
      if (salt.length < 16) throw new Error('invalid_salt');
      plaintext = decryptSecret(candidate.data, this.deriveKey(salt));
    } catch {
      throw new Error('invalid_signing_key_file');
    }
    let keys: unknown;
    try {
      keys = JSON.parse(plaintext);
    } catch {
      throw new Error('invalid_signing_key_file');
    }
    if (!Array.isArray(keys)) {
      throw new Error('invalid_signing_key_file');
    }
    return keys as StoredJwtKey[];
  }

  save(keys: StoredJwtKey[]): void {
    const directory = dirname(this.filePath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const salt = randomBytes(16);
    const encrypted = encryptSecret(JSON.stringify(keys), this.deriveKey(salt));
    const payload = JSON.stringify(
      {
        version: 2,
        salt: salt.toString('base64url'),
        data: encrypted,
      },
      null,
      2
    );
    const tempPath = `${this.filePath}.${randomBytes(6).toString('hex')}.tmp`;
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tempPath, 0o600);
    } catch {
      // Windows 上 chmod 可能不生效；仍通过目录/文件权限与部署方案约束。
    }
    renameSync(tempPath, this.filePath);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // 同上。
    }
  }
}

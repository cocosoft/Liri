import { describe, expect, it } from 'bun:test';
import { CloudAuth } from '../src/cloudAuth';
import {
  CommandSigningKeyStore,
  type CommandExecutor,
} from '../src/keyStore';

describe('command signing key store', () => {
  it('loads/saves keys through an external command and survives restart', () => {
    let stored = '';
    const calls: Array<{ command: string; args: string[] }> = [];
    const executor: CommandExecutor = (command, args, input) => {
      calls.push({ command, args });
      if (args[args.length - 1] === 'load') return stored;
      stored = input ?? '';
      return '';
    };
    const now = () => 1_800_000_000_000;
    const first = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyStore: new CommandSigningKeyStore({
        command: '/opt/kms/key-wrapper',
        executor,
      }),
    });
    const kid = first.keyRing.activeKid;
    expect(calls[0]).toEqual({
      command: '/opt/kms/key-wrapper',
      args: ['load'],
    });
    expect(stored).toContain('"version":1');
    expect(stored).toContain(kid);

    const second = new CloudAuth({
      dbPath: ':memory:',
      now,
      config: { issuer: 'https://auth.test' },
      keyStore: new CommandSigningKeyStore({
        command: '/opt/kms/key-wrapper',
        executor,
      }),
    });
    expect(second.keyRing.activeKid).toBe(kid);
    first.close();
    second.close();
  });

  it('rejects malformed command output and failed commands', () => {
    const malformed = new CommandSigningKeyStore({
      command: 'kms',
      executor: () => 'not-json',
    });
    expect(() => malformed.load()).toThrow();
    const failing = new CommandSigningKeyStore({
      command: 'kms',
      executor: () => {
        throw new Error('provider unavailable');
      },
    });
    expect(() => failing.load()).toThrow();
  });
});

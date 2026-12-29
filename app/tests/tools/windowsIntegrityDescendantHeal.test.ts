/**
 * #1852：项目子文件残留 Low（父目录 Medium）应能被诊断发现，并在用户显式
 * --project-root 修复时恢复为 Medium。
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  healWindowsIntegrityPosture,
  inspectWindowsIntegrityPosture,
  type IcaclsRunner,
} from '@openliri/tool-runtime/bash/bashWindowsSandbox';

const norm = (p: string): string => resolve(p).toLowerCase();

describe('#1852 项目子项残留 Low 诊断与显式修复', () => {
  it('scanProjectDescendants 检出子文件 Low；--project-root 修复会一并恢复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-il-desc-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'liri-il-data-'));
    try {
      mkdirSync(join(root, 'output'), { recursive: true });
      const child = join(root, 'output', 'residual.txt');
      writeFileSync(child, 'x');
      const levels = new Map<string, 'Medium' | 'Low'>([[norm(child), 'Low']]);
      const runIcacls: IcaclsRunner = async (args) => {
        const target = args[0];
        if (args[1] === '/setintegritylevel') {
          levels.set(
            norm(target),
            String(args[2]).includes('Medium') ? 'Medium' : 'Low'
          );
          return { ok: true, stdout: '', stderr: '' };
        }
        if (args.length === 1) {
          const level = levels.get(norm(target)) ?? 'Medium';
          return {
            ok: true,
            stdout: `Mandatory Label\\${level} Mandatory Level:(NW)\n`,
            stderr: '',
          };
        }
        return { ok: true, stdout: '', stderr: '' };
      };

      const posture = await inspectWindowsIntegrityPosture({
        runIcacls,
        dataDir,
        projectRoot: root,
        scanProjectDescendants: true,
      });
      expect(posture.ok).toBe(false);
      expect(posture.low.map((item) => norm(item.path))).toContain(norm(child));

      const healed = await healWindowsIntegrityPosture({
        runIcacls,
        dataDir,
        projectRoot: root,
        platform: 'win32',
        includeProjectRoot: true,
        scanProjectDescendants: true,
      });
      expect(healed.repaired.map((p) => norm(p))).toContain(norm(child));
      expect(healed.posture.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('子文件无 WRITE_OWNER 时先临时授予并还原（真实残留修复路径）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'liri-il-wo-'));
    const dataDir = mkdtempSync(join(tmpdir(), 'liri-il-data-'));
    try {
      mkdirSync(join(root, 'output'), { recursive: true });
      const child = join(root, 'output', 'no-wo.txt');
      writeFileSync(child, 'x');
      const levels = new Map<string, 'Medium' | 'Low'>([[norm(child), 'Low']]);
      const writeOwner = new Set<string>();
      const runIcacls: IcaclsRunner = async (args) => {
        const target = args[0];
        if (args[1] === '/grant') {
          if (!String(args[2]).includes('(WO)')) {
            return { ok: false, stdout: '', stderr: 'bad grant' };
          }
          writeOwner.add(norm(target));
          return { ok: true, stdout: '', stderr: '' };
        }
        if (args[1] === '/remove:g') {
          writeOwner.delete(norm(target));
          return { ok: true, stdout: '', stderr: '' };
        }
        if (args[1] === '/setintegritylevel') {
          if (
            levels.get(norm(target)) === 'Low' &&
            !writeOwner.has(norm(target))
          ) {
            return { ok: false, stdout: '', stderr: 'Access is denied.' };
          }
          levels.set(
            norm(target),
            String(args[2]).includes('Medium') ? 'Medium' : 'Low'
          );
          return { ok: true, stdout: '', stderr: '' };
        }
        if (args.length === 1) {
          const level = levels.get(norm(target)) ?? 'Medium';
          return {
            ok: true,
            stdout: `Mandatory Label\\${level} Mandatory Level:(NW)\n`,
            stderr: '',
          };
        }
        return { ok: true, stdout: '', stderr: '' };
      };

      const healed = await healWindowsIntegrityPosture({
        runIcacls,
        dataDir,
        projectRoot: root,
        platform: 'win32',
        includeProjectRoot: true,
        scanProjectDescendants: true,
        resolveUserSid: async () => 'S-1-5-21-test',
      });
      expect(healed.repaired.map((p) => norm(p))).toContain(norm(child));
      expect(healed.posture.ok).toBe(true);
      expect(writeOwner.has(norm(child))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

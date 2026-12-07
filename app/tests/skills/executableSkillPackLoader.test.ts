/**
 * 2026-12-08（P2 阶段 1）：可执行技能包登记与校验回归。
 *
 * 守护：默认关闭不扫描；清单严格校验（入口/权限/资产不得越出包目录）；
 * 敏感权限标记；违规包进入 invalid 而不是让扫描整体失败。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadExecutableSkillPacks } from '@modules/skills/loaders/executable/ExecutableSkillPackLoader';

const ENV_KEY = 'FEATURE_EXECUTABLE_SKILLS';
const originalEnv = process.env[ENV_KEY];

function withPack(
  root: string,
  name: string,
  manifest: Record<string, unknown>,
  files: string[] = ['main.js']
): string {
  const packDir = join(root, name);
  mkdirSync(packDir, { recursive: true });
  for (const file of files) {
    const target = join(packDir, file);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, '// entry', 'utf-8');
  }
  writeFileSync(
    join(packDir, 'skill.json'),
    JSON.stringify(manifest, null, 2),
    'utf-8'
  );
  return packDir;
}

afterEach(() => {
  if (originalEnv === undefined) {
    delete process.env[ENV_KEY];
  } else {
    process.env[ENV_KEY] = originalEnv;
  }
});

describe('可执行技能包登记', () => {
  it('默认关闭：即使存在合法包也不扫描', () => {
    delete process.env[ENV_KEY];
    const root = mkdtempSync(join(tmpdir(), 'exec-skill-off-'));
    try {
      withPack(root, 'office-render', {
        name: 'office-render',
        version: '1.0.0',
        entry: 'main.js',
      });
      const result = loadExecutableSkillPacks(root);
      expect(result.enabled).toBe(false);
      expect(result.packs).toHaveLength(0);
      expect(result.invalid).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('开启后解析合法包：入口/资产绝对路径 + 敏感权限标记', () => {
    process.env[ENV_KEY] = 'true';
    const root = mkdtempSync(join(tmpdir(), 'exec-skill-on-'));
    try {
      const packDir = withPack(
        root,
        'office-render',
        {
          name: 'office-render',
          version: '1.0.0',
          description: '渲染办公文档',
          entry: 'main.js',
          permissions: ['file-write'],
          assets: ['assets'],
        },
        ['main.js', 'assets/template.docx']
      );
      mkdirSync(join(packDir, 'assets'), { recursive: true });

      const result = loadExecutableSkillPacks(root);
      expect(result.enabled).toBe(true);
      expect(result.invalid).toHaveLength(0);
      expect(result.packs).toHaveLength(1);

      const pack = result.packs[0]!;
      expect(pack.name).toBe('office-render');
      expect(pack.entry).toBe(join(packDir, 'main.js'));
      expect(pack.assets).toEqual([join(packDir, 'assets')]);
      expect(pack.sensitive).toBe(true);
      expect(pack.runtime).toBe('node');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runtime：ts 推断 bun；显式非法值拒绝', () => {
    process.env[ENV_KEY] = 'true';
    const root = mkdtempSync(join(tmpdir(), 'exec-skill-runtime-'));
    try {
      withPack(
        root,
        'ts-pack',
        { name: 'ts-pack', version: '1.0.0', entry: 'main.ts' },
        ['main.ts']
      );
      withPack(root, 'bad-runtime', {
        name: 'bad-runtime',
        version: '1.0.0',
        entry: 'main.js',
        runtime: 'deno',
      });

      const result = loadExecutableSkillPacks(root);
      expect(result.packs.map((pack) => pack.name)).toEqual(['ts-pack']);
      expect(result.packs[0]!.runtime).toBe('bun');
      expect(result.invalid.map((item) => item.pack)).toEqual(['bad-runtime']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('拒绝越界 / 绝对路径 / 未知权限 / 缺失入口', () => {
    process.env[ENV_KEY] = 'true';
    const root = mkdtempSync(join(tmpdir(), 'exec-skill-bad-'));
    try {
      withPack(root, 'escape', {
        name: 'escape',
        version: '1.0.0',
        entry: '../evil.js',
      });
      withPack(root, 'absolute', {
        name: 'absolute',
        version: '1.0.0',
        entry: 'C:/Windows/system32/evil.js',
      });
      withPack(root, 'bad-perm', {
        name: 'bad-perm',
        version: '1.0.0',
        entry: 'main.js',
        permissions: ['root'],
      });
      withPack(root, 'missing-entry', {
        name: 'missing-entry',
        version: '1.0.0',
        entry: 'nope.js',
      });
      withPack(root, 'bad-assets', {
        name: 'bad-assets',
        version: '1.0.0',
        entry: 'main.js',
        assets: ['../outside'],
      });

      const result = loadExecutableSkillPacks(root);
      expect(result.packs).toHaveLength(0);
      expect(result.invalid.map((item) => item.pack).sort()).toEqual([
        'absolute',
        'bad-assets',
        'bad-perm',
        'escape',
        'missing-entry',
      ]);
      const allErrors = result.invalid
        .flatMap((item) => item.errors)
        .join('\n');
      expect(allErrors).toContain('不能越出技能包目录');
      expect(allErrors).toContain('不能是绝对路径');
      expect(allErrors).toContain('未知权限');
      expect(allErrors).toContain('entry 指向的文件不存在');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('拒绝重复 name 与链接目录逃逸', () => {
    process.env[ENV_KEY] = 'true';
    const root = mkdtempSync(join(tmpdir(), 'exec-skill-dup-'));
    const outside = mkdtempSync(join(tmpdir(), 'exec-skill-outside-'));
    try {
      withPack(root, 'dup-a', {
        name: 'dup',
        version: '1.0.0',
        entry: 'main.js',
      });
      withPack(root, 'dup-b', {
        name: 'dup',
        version: '1.0.0',
        entry: 'main.js',
      });
      const linkedDir = withPack(root, 'linked', {
        name: 'linked',
        version: '1.0.0',
        entry: 'main.js',
        assets: ['assets'],
      });

      let linked = false;
      try {
        symlinkSync(
          outside,
          join(linkedDir, 'assets'),
          process.platform === 'win32' ? 'junction' : 'dir'
        );
        linked = true;
      } catch {
        // 无权限创建链接（如未开开发者模式）⇒ 跳过该子断言
      }

      const result = loadExecutableSkillPacks(root);
      expect(
        result.invalid.some((item) =>
          item.errors.join('\n').includes('name 与已加载技能包重复')
        )
      ).toBe(true);
      expect(result.packs.filter((pack) => pack.name === 'dup')).toHaveLength(
        1
      );

      if (linked) {
        expect(
          result.invalid.some(
            (item) =>
              item.pack === 'linked' &&
              item.errors.join('\n').includes('真实路径越出')
          )
        ).toBe(true);
        expect(result.packs.map((pack) => pack.name)).toEqual(['dup']);
      } else {
        // 链接创建失败 ⇒ assets 目录不存在，同样应判非法
        expect(result.packs.map((pack) => pack.name)).toEqual(['dup']);
        expect(result.invalid.some((item) => item.pack === 'linked')).toBe(
          true
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

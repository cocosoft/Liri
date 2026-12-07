/**
 * 2026-12-08（P1-3）：第三方技能治理回归。
 *
 * 1. 敏感权限判定（command/file-write/host-access ⇒ 需审批）；
 * 2. ClawHub 技能必须是**可用的 prompt 型**（读取 SKILL.md），而不是占位 executable；
 * 3. enabled 状态映射到 isEnabled（禁用技能不被 registry 展示）；
 * 4. 版本锁定：已锁定且远端版本不同 ⇒ 拒绝更新且保留旧版本。
 */
import { describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildClawHubSkill } from '@modules/skills/loaders/adapter/clawhub/ClawHubAdapter';
import { skillMdRequiresApproval } from '@modules/skills/loaders/adapter/SkillPermission';
import {
  BaseThirdPartyAdapter,
  isUpdateAllowedByPin,
} from '@modules/skills/loaders/adapter/BaseThirdPartyAdapter';
import type { InstalledThirdPartySkill } from '@modules/skills/loaders/adapter/types';
import type { ThirdPartySkillSearchResult } from '@modules/skills/loaders/adapter/ThirdPartySkillAdapter';
import { SkillSource, SkillLoadMethod } from '@modules/skills/types';
import type { Skill } from '@modules/skills/types';

const SENSITIVE_MD = `---
name: risky
description: risky skill
permissions: [command]
---

# Risky Skill

执行高风险操作。
`;

const SAFE_MD = `---
name: safe
description: safe skill
permissions: [network]
---

# Safe Skill

只读网络。
`;

describe('第三方技能治理', () => {
  it('敏感权限判定：command ⇒ 需审批；network ⇒ 不需要', () => {
    expect(skillMdRequiresApproval(SENSITIVE_MD)).toBe(true);
    expect(skillMdRequiresApproval(SAFE_MD)).toBe(false);
    expect(skillMdRequiresApproval('# no frontmatter')).toBe(false);
  });

  it('ClawHub 技能为 prompt 型，正文来自 SKILL.md', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clawhub-skill-'));
    try {
      writeFileSync(join(dir, 'SKILL.md'), SENSITIVE_MD, 'utf-8');
      const skill = buildClawHubSkill({
        meta: {
          id: 'demo/risky',
          name: 'risky',
          version: '1.0.0',
          description: 'risky skill',
          author: 'tester',
        },
        installPath: dir,
        enabled: false,
        installedAt: 1,
        updatedAt: 1,
        files: ['SKILL.md'],
      } as never);

      expect(skill.impl.kind).toBe('prompt');
      if (skill.impl.kind !== 'prompt') throw new Error('not prompt');
      const parts = await skill.impl.getPromptForCommand('', {});
      expect(parts[0]?.text).toContain('执行高风险操作');
      expect(skill.skillRoot).toBe(dir);
      expect(skill.isEnabled?.()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('第三方技能版本锁定', () => {
  it('isUpdateAllowedByPin：未锁 / 同版本允许，不同版本拒绝', () => {
    expect(isUpdateAllowedByPin(undefined, '2.0.0')).toBe(true);
    expect(isUpdateAllowedByPin('1.0.0', '1.0.0')).toBe(true);
    expect(isUpdateAllowedByPin('1.0.0', '2.0.0')).toBe(false);
  });

  it('已锁定 ⇒ updateSkill 拒绝并保留旧版本；解除后恢复更新', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pin-skill-'));
    const adapter = new PinTestAdapter({ skillsPath: dir });
    try {
      await adapter.initialize();
      await adapter.installSkill('demo');

      expect(await adapter.setPinnedVersion('demo', '9.9.9')).toBe(false);
      expect(await adapter.setPinnedVersion('demo', '1.0.0')).toBe(true);

      adapter.remoteVersion = '2.0.0';
      expect(await adapter.updateSkill('demo')).toBeNull();

      const pinned = await adapter.getLocalStore().getSkill('demo');
      expect(pinned?.meta.version).toBe('1.0.0');
      expect(pinned?.pinnedVersion).toBe('1.0.0');
      expect(existsSync(join(dir, 'demo.tmp'))).toBe(false);

      expect(await adapter.setPinnedVersion('demo')).toBe(true);
      const updated = await adapter.updateSkill('demo');
      expect(updated?.version).toBe('2.0.0');
      const stored = await adapter.getLocalStore().getSkill('demo');
      expect(stored?.pinnedVersion).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** 最小可安装适配器：只服务版本锁定用例（不触网） */
class PinTestAdapter extends BaseThirdPartyAdapter<InstalledThirdPartySkill> {
  readonly name = 'pin-test';
  readonly displayName = '版本锁定测试适配器';
  remoteVersion = '1.0.0';

  protected toSkill(internal: InstalledThirdPartySkill): Skill {
    return {
      name: internal.meta.name,
      description: internal.meta.description,
      source: SkillSource.THIRD_PARTY,
      loadMethod: SkillLoadMethod.ADAPTER,
      loadedFrom: 'pin-test',
      version: internal.meta.version,
      impl: {
        kind: 'prompt',
        getPromptForCommand: async () => [{ type: 'text', text: '# demo' }],
      },
    };
  }

  protected toSearchResult(
    internal: InstalledThirdPartySkill
  ): ThirdPartySkillSearchResult {
    return {
      id: internal.meta.id,
      name: internal.meta.name,
      version: internal.meta.version,
      description: internal.meta.description,
      author: internal.meta.author,
    };
  }

  protected async doInstall(
    skillId: string,
    _sourceUrl?: string,
    targetPath?: string
  ): Promise<InstalledThirdPartySkill> {
    const installPath =
      targetPath ?? this.getLocalStore().getSkillInstallPath(skillId);
    mkdirSync(installPath, { recursive: true });
    writeFileSync(join(installPath, 'SKILL.md'), '# demo', 'utf-8');
    return {
      meta: {
        id: skillId,
        name: 'demo',
        version: this.remoteVersion,
        description: 'demo skill',
        author: 'tester',
      },
      installPath,
      installedAt: Date.now(),
      updatedAt: Date.now(),
      enabled: true,
      files: ['SKILL.md'],
    };
  }

  protected async doUninstall(): Promise<void> {
    // 用例不覆盖卸载
  }

  protected async doSearchRemote(): Promise<ThirdPartySkillSearchResult[]> {
    return [];
  }
}

/**
 * 技能安装能力回归（2026-12-15，P0）
 *
 * 覆盖：统一安装服务（Markdown / 目录 / zip / 更新 / 删除热重载 / 敏感权限审批）、
 * skill(op="install") 族工具与旧名 alias、skill-creator 提示词不再承诺「写入即自动注册」。
 */
import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
} from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type http from 'http';
import { PassThrough } from 'stream';
import AdmZip from 'adm-zip';

import {
  resolveUserSkillsDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { ToolExecutionStatus } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  initBuiltinSkills,
  installSkill,
  reloadUserSkills,
  skillInjectionService,
  skillRegistry,
} from '@modules/skills';
import {
  BundledSkillLoader,
  BUNDLED_SKILL_NAMES,
} from '@modules/skills/loaders/sources/BundledSkillLoader';
import { skillCommand } from '@modules/commands/builtin/skill/index.js';
import {
  handleDeleteSkill,
  handleImportSkill,
  handleListSystemSkills,
  handleToggleSkill,
} from '../../src/infrastructure/http/handlers/skills-handlers';
import type { PromptImplementation, Skill } from '@modules/skills/types';
import {
  createSkillFamilyTool,
  SkillInstallTool,
  SkillListTool,
  SkillTool,
} from '@openliri/tool-agent';
import { setCoreApiAppDeps } from '../../src/runtime/api/CoreAPIImpl';
import {
  createSkillsHelperOpsFacade,
  createSkillsOpsFacade,
} from '../../src/entrypoints/coreApiAppDepsFacades';
import { minimalCoreApiAppDeps } from '../helpers/coreApiAppDeps';

// 2026-12-27（P1-2 切片 15）：技能端口/辅助能力经组合根门面注入 ⇒ 装配最小依赖
setCoreApiAppDeps(
  minimalCoreApiAppDeps({
    skillsOps: createSkillsOpsFacade(),
    skillsHelpers: createSkillsHelperOpsFacade(),
  })
);

function skillMd(
  name: string,
  description: string,
  body = '# Body\n\nDo the thing.',
  extra = ''
): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n${body}\n`;
}

/** 手写最小 stored(zip) 字节：保留原始条目名（AdmZip 会把 ../ 归一化掉） */
function storedZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

let root: string;

// initBuiltinSkills 会向全局单例写入内置技能；本文件多处调用它，
// 记录进入本文件前的注册表并在 afterAll 恢复，避免污染同进程后续测试。
const INITIAL_SKILLS = skillRegistry
  .getAll({ includeDisabled: true })
  .map((skill) => ({
    skill,
    enabled: skill.isEnabled?.() ?? true,
  }));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'liri-skill-install-'));
  setUserDataDirOverride(root);
});

afterEach(() => {
  for (const skill of skillRegistry.getAll({ includeDisabled: true })) {
    if (skill.loadedFrom === 'user') skillRegistry.unregister(skill.name);
  }
  setUserDataDirOverride(null);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // @ignore-catch — Windows 句柄可能延迟释放，清理失败不影响断言
  }
});

afterAll(() => {
  skillRegistry.clear();
  for (const { skill, enabled } of INITIAL_SKILLS) {
    skillRegistry.register(skill);
    skillRegistry.setEnabled(skill.name, enabled);
  }
});

describe('installSkill：Markdown / 更新 / 单一事实源', () => {
  it('content 安装：写盘 → 注册表可见 → 列表可查', async () => {
    const res = await installSkill({
      content: skillMd('demo-install-a', 'desc A'),
    });
    expect(res.name).toBe('demo-install-a');
    expect(res.enabled).toBe(true);
    expect(res.requiresApproval).toBe(false);
    expect(res.updated).toBe(false);
    expect(
      existsSync(join(resolveUserSkillsDir(), 'demo-install-a', 'SKILL.md'))
    ).toBe(true);
    expect(skillRegistry.get('demo-install-a')?.description).toBe('desc A');
    expect(skillRegistry.get('demo-install-a')?.loadedFrom).toBe('user');

    const list = await new SkillListTool().execute({}, {} as never);
    const data = list.data as { skills: Array<{ name: string }> };
    expect(data.skills.map((s) => s.name)).toContain('demo-install-a');
  });

  it('同名更新：默认拒绝覆盖；overwrite=true 后注册表与 SkillTool 均刷新', async () => {
    await installSkill({
      content: skillMd('demo-update', 'v1', 'BODY_V1'),
    });
    await expect(
      installSkill({ content: skillMd('demo-update', 'v2', 'BODY_V2') })
    ).rejects.toThrow('overwrite=true');

    const tool = new SkillTool();
    const first = await tool.execute({ name: 'demo-update' }, {} as never);
    expect(String(first.data)).toContain('BODY_V1');

    const res = await installSkill({
      content: skillMd('demo-update', 'v2', 'BODY_V2'),
      overwrite: true,
    });
    expect(res.updated).toBe(true);
    expect(skillRegistry.get('demo-update')?.description).toBe('v2');
    const disk = await readFile(
      join(resolveUserSkillsDir(), 'demo-update', 'SKILL.md'),
      'utf8'
    );
    expect(disk).toContain('BODY_V2');

    const second = await tool.execute({ name: 'demo-update' }, {} as never);
    expect(String(second.data)).toContain('BODY_V2');
  });

  it('磁盘删除后 reload 会从注册表移除并刷新注入统计', async () => {
    const res = await installSkill({
      content: skillMd('demo-del', 'to be removed'),
    });
    expect(skillRegistry.has('demo-del')).toBe(true);
    rmSync(res.path, { recursive: true, force: true });
    const stats = await reloadUserSkills();
    expect(stats.removed).toBeGreaterThanOrEqual(1);
    expect(skillRegistry.has('demo-del')).toBe(false);
  });

  it('缺少 description / name 与 frontmatter 不一致 / 缺来源 ⇒ 可行动报错', async () => {
    await expect(
      installSkill({ content: '---\nname: demo-bad\n---\n\nbody' })
    ).rejects.toThrow('description');
    await expect(
      installSkill({
        name: 'other-name',
        content: skillMd('demo-mismatch', 'desc'),
      })
    ).rejects.toThrow('不一致');
    await expect(installSkill({})).rejects.toThrow('缺少安装来源');
  });

  it('重启后 initBuiltinSkills 仍尊重用户技能 .enabled=false（不绕过审批）', async () => {
    const res = await installSkill({
      content: skillMd(
        'demo-restart-gate',
        '重启审批门控',
        '# Gated',
        'permissions: [command]\n'
      ),
    });
    expect(res.requiresApproval).toBe(true);
    // initBuiltinSkills 会向全局单例写入内置技能；测试结束恢复快照，
    // 避免同进程后续用例（如 SkillTool 内置技能断言）被残留状态污染。
    const snapshot = skillRegistry
      .getAll({ includeDisabled: true })
      .map((skill) => ({
        skill,
        enabled: skill.isEnabled?.() ?? true,
      }));
    try {
      skillRegistry.clear();
      await initBuiltinSkills();
      expect(skillRegistry.has('demo-restart-gate')).toBe(false);
      expect(
        skillRegistry.has('demo-restart-gate', { includeDisabled: true })
      ).toBe(true);
    } finally {
      skillRegistry.clear();
      for (const { skill, enabled } of snapshot) {
        skillRegistry.register(skill);
        skillRegistry.setEnabled(skill.name, enabled);
      }
    }
  });

  it('敏感权限技能标记待审批（.enabled=false，注册为禁用）', async () => {
    const res = await installSkill({
      content: skillMd(
        'demo-gated',
        'needs command permission',
        '# Body',
        'permissions: [command]\n'
      ),
    });
    expect(res.requiresApproval).toBe(true);
    expect(res.enabled).toBe(false);
    expect(existsSync(join(res.path, '.enabled'))).toBe(true);
    expect(skillRegistry.has('demo-gated')).toBe(false);
    expect(skillRegistry.has('demo-gated', { includeDisabled: true })).toBe(
      true
    );
  });
});

describe('installSkill：目录 / zip / URL 边界', () => {
  it('目录安装：复制 references，frontmatter.name 优先于目录名', async () => {
    const srcDir = join(root, 'src-pkg');
    await mkdir(join(srcDir, 'references'), { recursive: true });
    await writeFile(
      join(srcDir, 'SKILL.md'),
      skillMd('demo-dir-skill', 'dir desc'),
      'utf8'
    );
    await writeFile(join(srcDir, 'references', 'guide.md'), '# Guide', 'utf8');
    const res = await installSkill({ path: srcDir });
    expect(res.name).toBe('demo-dir-skill');
    const ref = await readFile(
      join(resolveUserSkillsDir(), 'demo-dir-skill', 'references', 'guide.md'),
      'utf8'
    );
    expect(ref).toBe('# Guide');
  });

  it('zip 安装：剥离外层目录并保留附件；zip-slip 路径被拒绝', async () => {
    const zip = new AdmZip();
    zip.addFile(
      'pkg/SKILL.md',
      Buffer.from(skillMd('demo-zip', 'zip desc'), 'utf8')
    );
    zip.addFile('pkg/references/a.md', Buffer.from('ref-a', 'utf8'));
    const zipPath = join(root, 'demo.zip');
    await writeFile(zipPath, zip.toBuffer());
    const res = await installSkill({ path: zipPath });
    expect(res.name).toBe('demo-zip');
    const ref = await readFile(
      join(resolveUserSkillsDir(), 'demo-zip', 'references', 'a.md'),
      'utf8'
    );
    expect(ref).toBe('ref-a');

    const badPath = join(root, 'bad.zip');
    await writeFile(
      badPath,
      storedZip([
        { name: 'SKILL.md', content: skillMd('demo-evil', 'evil') },
        { name: '../evil.md', content: 'evil' },
      ])
    );
    await expect(installSkill({ path: badPath })).rejects.toThrow('非法路径');
  });

  it('URL 安装拒绝本机 / 内网地址（不发起请求）', async () => {
    await expect(
      installSkill({ url: 'http://127.0.0.1:8080/skill.md' })
    ).rejects.toThrow('本机或内网');
    await expect(installSkill({ url: 'file:///tmp/skill.md' })).rejects.toThrow(
      'http/https'
    );
  });
});

describe('B4 技能安装与使用端到端验证（initBuiltinSkills → install → list/view/run → 注入）', () => {
  it('安装后全部内置技能 + 1 个用户技能可见、view/run 返回新内容、注入块包含该技能，overwrite 更新生效', async () => {
    await initBuiltinSkills();
    const family = createSkillFamilyTool();
    const ctx = {} as never;
    const installed = await family.execute(
      {
        op: 'install',
        content: skillMd(
          'demo-e2e',
          '端到端验证技能',
          '# E2E 技能正文\n\nE2E_MARKER_V1'
        ),
      },
      ctx
    );
    expect(installed.status).toBe(ToolExecutionStatus.SUCCESS);

    // list：内置技能 + 用户 1，且模型可见
    const listed = await family.execute({ op: 'list' }, ctx);
    const listData = listed.data as {
      skills: Array<{ name: string }>;
      total: number;
    };
    expect(listData.total).toBe(BUNDLED_SKILL_NAMES.length + 1);
    const names = listData.skills.map((s) => s.name);
    expect(names).toContain('skill-creator');
    expect(names).toContain('demo-e2e');

    // view / run：实际读取到用户技能正文
    const viewed = await family.execute({ op: 'view', name: 'demo-e2e' }, ctx);
    const viewData = viewed.data as { content: string; name: string };
    expect(viewData.name).toBe('demo-e2e');
    expect(viewData.content).toContain('E2E_MARKER_V1');
    const ran = await family.execute({ op: 'run', name: 'demo-e2e' }, ctx);
    expect(String(ran.data)).toContain('E2E_MARKER_V1');

    // 注入块：新技能立即可见（无需重启/手动刷新）
    const prompt = skillInjectionService.getInjectionPrompt();
    expect(prompt).toContain('<name>demo-e2e</name>');
    expect(prompt).toContain('<name>skill-creator</name>');

    // overwrite 更新后 view/run 返回新正文
    await family.execute(
      {
        op: 'install',
        content: skillMd(
          'demo-e2e',
          '端到端验证技能',
          '# E2E 技能正文\n\nE2E_MARKER_V2'
        ),
        overwrite: true,
      },
      ctx
    );
    const reran = await family.execute({ op: 'run', name: 'demo-e2e' }, ctx);
    expect(String(reran.data)).toContain('E2E_MARKER_V2');
  });
});

describe('B6 CLI /skill：reload 走运行时热重载，enable/disable 落盘生效', () => {
  it('/skill reload 将磁盘变更同步到运行时 registry 与注入块；enable/disable 持久化 .enabled', async () => {
    await initBuiltinSkills();
    const res = await installSkill({
      content: skillMd('demo-cli', 'CLI v1', 'CLI_BODY_V1'),
    });
    const loadSkillCommand = skillCommand.load;
    if (!loadSkillCommand) throw new Error('skillCommand.load 缺失');
    const loaded = await loadSkillCommand();
    const execute = loaded.execute;
    if (!execute) throw new Error('skillCommand.execute 缺失');
    const ctx = {} as never;

    // 模拟外部手改磁盘文件（未经安装工具/HTTP），运行时仍是旧版本
    await writeFile(
      join(res.path, 'SKILL.md'),
      skillMd('demo-cli', 'CLI v2', 'CLI_BODY_V2'),
      'utf8'
    );
    expect(skillRegistry.get('demo-cli')?.description).toBe('CLI v1');

    const reload = await execute('reload', ctx);
    expect(reload.success).toBe(true);
    expect(String(reload.message)).toContain('更新 1');
    expect(skillRegistry.get('demo-cli')?.description).toBe('CLI v2');
    expect(skillInjectionService.getInjectionPrompt()).toContain(
      '<name>demo-cli</name>'
    );

    // disable：写 .enabled=false + 运行时禁用 + 注入移除
    const disabled = await execute('disable demo-cli', ctx);
    expect(disabled.success).toBe(true);
    expect(skillRegistry.has('demo-cli')).toBe(false);
    expect(skillInjectionService.getInjectionPrompt()).not.toContain(
      '<name>demo-cli</name>'
    );
    expect(
      existsSync(join(resolveUserSkillsDir(), 'demo-cli', '.enabled'))
    ).toBe(true);

    // enable：移除 .enabled + 运行时恢复 + 注入恢复
    const enabled = await execute('enable demo-cli', ctx);
    expect(enabled.success).toBe(true);
    expect(skillRegistry.has('demo-cli')).toBe(true);
    expect(skillInjectionService.getInjectionPrompt()).toContain(
      '<name>demo-cli</name>'
    );
    expect(
      existsSync(join(resolveUserSkillsDir(), 'demo-cli', '.enabled'))
    ).toBe(false);
  });
});

function makeHttpReq(body?: unknown): http.IncomingMessage {
  const req = new PassThrough() as unknown as http.IncomingMessage &
    PassThrough;
  const headers: Record<string, string> = {};
  const payload =
    body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
  if (payload) headers['content-length'] = String(payload.length);
  Object.assign(req, {
    headers,
    method: body === undefined ? 'GET' : 'POST',
    url: '/',
  });
  if (payload) {
    process.nextTick(() => req.end(payload));
  }
  return req;
}

function makeHttpRes(): {
  res: http.ServerResponse;
  result: () => { status: number; body: unknown };
} {
  let status = 0;
  let text = '';
  const res = {
    writeHead: (...args: unknown[]) => {
      status = Number(args[0]);
      return res;
    },
    end: (chunk?: string | Buffer) => {
      if (chunk) text += chunk.toString();
      return res;
    },
    setHeader: () => res,
  } as unknown as http.ServerResponse;
  return {
    res,
    result: () => ({ status, body: text ? JSON.parse(text) : null }),
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('waitFor 超时');
}

describe('B7 HTTP 技能 API：import → list → toggle → delete 与运行时/注入同步', () => {
  it('导入后列表可见；toggle 立即影响 registry 与注入块；删除后运行时移除', async () => {
    await initBuiltinSkills();

    const importRes = makeHttpRes();
    await handleImportSkill(
      makeHttpReq({
        skillId: 'demo-http',
        files: { 'SKILL.md': skillMd('demo-http', 'HTTP desc', 'HTTP_BODY') },
      }),
      importRes.res
    );
    expect(importRes.result().status).toBe(200);
    await waitFor(() => skillRegistry.has('demo-http'));

    const listRes = makeHttpRes();
    await handleListSystemSkills(makeHttpReq(), listRes.res);
    const listBody = listRes.result().body as {
      skills: Array<{ id: string }>;
      total: number;
    };
    expect(listBody.skills.map((s) => s.id)).toContain('demo-http');
    expect(listBody.total).toBeGreaterThanOrEqual(15);

    // disable：HTTP 切换后运行时与注入块立即移除
    const disableRes = makeHttpRes();
    await handleToggleSkill(
      makeHttpReq({ enabled: false }),
      disableRes.res,
      'demo-http'
    );
    expect(disableRes.result().status).toBe(200);
    expect(skillRegistry.has('demo-http')).toBe(false);
    expect(skillInjectionService.getInjectionPrompt()).not.toContain(
      '<name>demo-http</name>'
    );

    // enable：恢复运行时与注入块
    const enableRes = makeHttpRes();
    await handleToggleSkill(
      makeHttpReq({ enabled: true }),
      enableRes.res,
      'demo-http'
    );
    expect(enableRes.result().status).toBe(200);
    expect(skillRegistry.has('demo-http')).toBe(true);
    expect(skillInjectionService.getInjectionPrompt()).toContain(
      '<name>demo-http</name>'
    );

    // delete：删除磁盘并热重载移除运行时/注入
    const deleteRes = makeHttpRes();
    await handleDeleteSkill(makeHttpReq(), deleteRes.res, 'demo-http');
    expect(deleteRes.result().status).toBe(200);
    await waitFor(
      () => !skillRegistry.has('demo-http', { includeDisabled: true })
    );
    expect(skillInjectionService.getInjectionPrompt()).not.toContain(
      '<name>demo-http</name>'
    );
  });
});

describe('skill(op="install") 族工具与 skill-creator 提示词', () => {
  it('族工具支持 op=install 与旧名 skill_install（自动识别 source 文本）', async () => {
    const family = createSkillFamilyTool();
    expect(family.aliasInputDefaults?.skill_install).toEqual({ op: 'install' });
    expect(
      family.validateInput({
        op: 'install',
        content: skillMd('demo-family', 'family desc'),
      }).result
    ).toBe(true);

    const result = await family.execute(
      {
        op: 'install',
        source: skillMd('demo-family', 'family desc'),
      },
      {} as never
    );
    expect(result.status).toBe(ToolExecutionStatus.SUCCESS);
    const data = result.data as { name: string; enabled: boolean };
    expect(data.name).toBe('demo-family');
    expect(data.enabled).toBe(true);

    const fail = await new SkillInstallTool().execute({}, {} as never);
    expect(fail.status).toBe(ToolExecutionStatus.FAILURE);
    expect(fail.failureKind).toBe('tool_error');
  });

  it('skill-creator：指引调用 skill(op="install")，不再承诺「写入即自动注册」', async () => {
    const skills = await new BundledSkillLoader().loadSkills();
    const creator = skills.find((s) => s.name === 'skill-creator') as
      | Skill
      | undefined;
    expect(creator).toBeDefined();
    expect(creator?.allowedTools).toContain('skill');

    const impl = creator?.impl as PromptImplementation;
    const parts = await impl.getPromptForCommand('', {});
    const prompt = parts.map((p) => p.text).join('\n');
    expect(prompt).toContain('skill(op="install"');
    expect(prompt).not.toContain('写入即自动注册');
    expect(prompt).toContain('手写文件不会自动注册');
  });
});

/**
 * ProjectStore 项目上下文文件单测（P2-3）
 *
 * 覆盖方案 P0-1/P0-2 断言：
 * - create() 后 project-context.md 存在且含 sandboxPath（断点 2 根治）
 * - update() 改名后 context 文件同步刷新（P0-1）
 * - save() 幂等补写不破坏已有 content（P0-2）
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../ProjectStore';
import { WorkItemStore } from '../WorkItemStore';
import { setUserDataDirOverride } from '@openliri/infra/environment';

/** 临时目录（afterAll 清理） */
let tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 忽略清理失败 */
    }
  }
});

/** 创建使用独立临时目录的 ProjectStore */
function createIsolatedStore(): {
  store: ProjectStore;
  liriDir: string;
  sandboxPath: string;
} {
  const liriDir = mkdtempSync(join(tmpdir(), 'projstore-test-'));
  tmpDirs.push(liriDir);
  const workItemStore = new WorkItemStore(liriDir);
  const store = new ProjectStore(liriDir, workItemStore);
  const sandboxPath = join(liriDir, 'sandbox');
  return { store, liriDir, sandboxPath };
}

describe('ProjectStore project-context.md（P2-3）', () => {
  it('create() 后生成 project-context.md 且含 sandboxPath（断点 2 根治）', () => {
    const { store, liriDir, sandboxPath } = createIsolatedStore();

    const project = store.create({
      workspaceId: 'default',
      name: '测试项目',
      description: '用于验证上下文文件',
      sandboxPath,
    });

    const contextPath = join(
      liriDir,
      'projects',
      project.id,
      'project-context.md'
    );
    expect(existsSync(contextPath)).toBe(true);

    const content = readFileSync(contextPath, 'utf-8');
    expect(content).toContain('## 项目上下文');
    expect(content).toContain(`**名称**: 测试项目`);
    expect(content).toContain(`**文件夹**: ${sandboxPath}`);
  });

  it('update() 改名后 context 文件同步刷新（P0-1）', () => {
    const { store, liriDir, sandboxPath } = createIsolatedStore();

    const project = store.create({
      workspaceId: 'default',
      name: '原名',
      sandboxPath,
    });

    const contextPath = join(
      liriDir,
      'projects',
      project.id,
      'project-context.md'
    );
    const before = readFileSync(contextPath, 'utf-8');
    expect(before).toContain('**名称**: 原名');

    store.update(project.id, { name: '新名' });

    const after = readFileSync(contextPath, 'utf-8');
    expect(after).toContain('**名称**: 新名');
    expect(after).toContain(`**文件夹**: ${sandboxPath}`);
  });

  it('惰性迁移（旧路径 <id>.json）后 context 文件生成（P0-2）', () => {
    const { store, liriDir, sandboxPath } = createIsolatedStore();

    // 手工构造旧路径 <id>.json（模拟存量数据），不调 create()
    const legacyId = 'legacy-proj-1';
    const legacyPath = join(liriDir, 'projects', `${legacyId}.json`);
    const { mkdirSync, writeFileSync } =
      require('node:fs') as typeof import('node:fs');
    mkdirSync(join(liriDir, 'projects'), { recursive: true });
    writeFileSync(
      legacyPath,
      JSON.stringify({
        id: legacyId,
        workspaceId: 'default',
        name: '存量项目',
        description: '',
        status: 'active',
        phase: 'active',
        workItemIds: [],
        pdcaIds: [],
        tags: [],
        sandboxPath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      'utf-8'
    );

    // list() 触发惰性迁移 → save() → 幂等补写 context
    const projects = store.list('default');
    const migrated = projects.find((p) => p.id === legacyId);
    expect(migrated).toBeDefined();

    const contextPath = join(
      liriDir,
      'projects',
      legacyId,
      'project-context.md'
    );
    expect(existsSync(contextPath)).toBe(true);
    const content = readFileSync(contextPath, 'utf-8');
    expect(content).toContain(`**名称**: 存量项目`);
    expect(content).toContain(`**文件夹**: ${sandboxPath}`);
  });
});

/**
 * P0（2026-11-03，cwd 方案 §六.3）：sandboxPath **写入期校验**。
 * 背景：会话/项目元数据一旦指向不可用路径，工具链要到 spawn 期才炸
 *（libuv 把 chdir 失败误报成 cmd.exe 缺失）。校验必须在元数据落盘前拦截。
 */
describe('ProjectStore sandboxPath 写入期校验（P0，2026-11-03）', () => {
  it('拒绝相对路径 sandboxPath', () => {
    const { store } = createIsolatedStore();
    expect(() =>
      store.create({
        workspaceId: 'default',
        name: 'x',
        sandboxPath: 'relative/path',
      })
    ).toThrow(/绝对路径/);
  });

  it('拒绝已存在但不是目录的 sandboxPath', () => {
    const { store, liriDir } = createIsolatedStore();
    const filePath = join(liriDir, 'a-file.txt');
    writeFileSync(filePath, 'x', 'utf-8');
    expect(() =>
      store.create({ workspaceId: 'default', name: 'x', sandboxPath: filePath })
    ).toThrow(/不是目录/);
  });

  it('delaySandbox 允许目录尚不存在（延迟创建契约），但同样拒绝相对路径', () => {
    const { store, liriDir } = createIsolatedStore();
    const missing = join(liriDir, 'not-yet-created');
    const project = store.create({
      workspaceId: 'default',
      name: 'x',
      sandboxPath: missing,
      delaySandbox: true,
    });
    expect(project.sandboxPath).toBe(missing);
    expect(() =>
      store.create({
        workspaceId: 'default',
        name: 'y',
        sandboxPath: 'rel',
        delaySandbox: true,
      })
    ).toThrow(/绝对路径/);
  });

  it('有效绝对路径（不存在⇒自动创建 / 已存在目录）正常创建', () => {
    const { store, liriDir } = createIsolatedStore();
    const fresh = join(liriDir, 'fresh-sandbox');
    const p1 = store.create({
      workspaceId: 'default',
      name: 'a',
      sandboxPath: fresh,
    });
    expect(p1.sandboxPath).toBe(fresh);
    expect(existsSync(fresh)).toBe(true);
    // 已存在的目录作为另一个项目的显式路径同样合法
    const p2 = store.create({
      workspaceId: 'default',
      name: 'b',
      sandboxPath: fresh,
    });
    expect(p2.sandboxPath).toBe(fresh);
  });
});

/**
 * P1（2026-11-03）：默认项目工作区根由路径注册表提供（`LIRI_PROJECTS_DIR` 可覆盖），
 * 不再在 `ProjectStore.create()` 硬编码 `~/Documents/LiriProjects`。
 */
describe('ProjectStore 默认 sandboxPath 走注册表（P1，2026-11-03）', () => {
  const originalProjectsDir = process.env.LIRI_PROJECTS_DIR;

  afterEach(() => {
    if (originalProjectsDir === undefined) delete process.env.LIRI_PROJECTS_DIR;
    else process.env.LIRI_PROJECTS_DIR = originalProjectsDir;
  });

  it('未显式指定 ⇒ <LIRI_PROJECTS_DIR>/<projectId>（且延迟创建不落地）', () => {
    const root = mkdtempSync(join(tmpdir(), 'projects-root-'));
    tmpDirs.push(root);
    process.env.LIRI_PROJECTS_DIR = root;

    const { store } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '默认路径',
      delaySandbox: true,
    });

    expect(project.sandboxPath).toBe(join(root, project.id));
    // delaySandbox 契约：元数据已落盘，但目录尚未创建
    expect(existsSync(project.sandboxPath)).toBe(false);
  });

  it('显式 sandboxPath 优先于 LIRI_PROJECTS_DIR（用户选择不被覆盖）', () => {
    const root = mkdtempSync(join(tmpdir(), 'projects-root-'));
    tmpDirs.push(root);
    process.env.LIRI_PROJECTS_DIR = root;

    const { store, liriDir } = createIsolatedStore();
    const explicit = join(liriDir, 'explicit-sandbox');
    const project = store.create({
      workspaceId: 'default',
      name: '显式路径',
      sandboxPath: explicit,
      delaySandbox: true,
    });

    expect(project.sandboxPath).toBe(explicit);
  });

  it('用户设置 projectsDirectory 生效（P2：环境变量未设时用它）', () => {
    const home = mkdtempSync(join(tmpdir(), 'projects-home-'));
    tmpDirs.push(home);
    const configured = mkdtempSync(join(tmpdir(), 'projects-configured-'));
    tmpDirs.push(configured);
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({ projectsDirectory: configured }),
      'utf-8'
    );
    delete process.env.LIRI_PROJECTS_DIR;
    setUserDataDirOverride(home);

    try {
      const { store } = createIsolatedStore();
      const project = store.create({
        workspaceId: 'default',
        name: '走设置',
        delaySandbox: true,
      });
      expect(project.sandboxPath).toBe(join(configured, project.id));
    } finally {
      setUserDataDirOverride(null);
    }
  });
});

/**
 * P0-1（2026-12-05）：`pdcaIds` 单一写入口。
 *
 * 背景：启动编排曾经由 HTTP 处理器直接读改写 `project.json`，与
 * `ProjectStore.addPdca()` 形成两条写路径。本组锁定 Store 的同步读改写语义：
 * 连续/跨实例关联都不能丢 id。
 */
describe('ProjectStore.addPdca（P0-1 单一写入口）', () => {
  const readPdcaIds = (liriDir: string, projectId: string): string[] => {
    const raw = readFileSync(
      join(liriDir, 'projects', projectId, 'project.json'),
      'utf-8'
    );
    return (JSON.parse(raw) as { pdcaIds?: string[] }).pdcaIds ?? [];
  };

  it('连续关联两个任务 id 均保留', () => {
    const { store, liriDir } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '关联测试',
      delaySandbox: true,
    });

    store.addPdca(project.id, 'pdca_a');
    store.addPdca(project.id, 'pdca_b');

    expect(readPdcaIds(liriDir, project.id)).toEqual(['pdca_a', 'pdca_b']);
  });

  it('跨实例关联不丢（无跨调用内存缓存）', () => {
    const { store, liriDir } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '跨实例',
      delaySandbox: true,
    });

    store.addPdca(project.id, 'pdca_a');
    const second = new ProjectStore(liriDir, new WorkItemStore(liriDir));
    second.addPdca(project.id, 'pdca_b');

    expect(readPdcaIds(liriDir, project.id)).toEqual(['pdca_a', 'pdca_b']);
  });

  it('重复关联同一 id 幂等', () => {
    const { store, liriDir } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '幂等',
      delaySandbox: true,
    });

    store.addPdca(project.id, 'pdca_a');
    store.addPdca(project.id, 'pdca_a');

    expect(readPdcaIds(liriDir, project.id)).toEqual(['pdca_a']);
  });

  it('项目不存在返回 null', () => {
    const { store } = createIsolatedStore();
    expect(store.addPdca('proj_missing', 'pdca_a')).toBeNull();
  });
});

/**
 * P1-4（2026-12-05）：编排阶段快照写入。
 *
 * 快照只服务项目上下文注入；`lastFailedAt` 必须在阶段推进时保留，
 * 否则“最近失败”会被下一次 running 冲掉。
 */
describe('ProjectStore.setPdcaSnapshot（P1-4）', () => {
  const readSnapshot = (
    liriDir: string,
    projectId: string
  ): Record<string, unknown> | undefined => {
    const raw = readFileSync(
      join(liriDir, 'projects', projectId, 'project.json'),
      'utf-8'
    );
    return (JSON.parse(raw) as { pdcaSnapshot?: Record<string, unknown> })
      .pdcaSnapshot;
  };

  it('写入阶段/状态/待审批', () => {
    const { store, liriDir } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '快照',
      delaySandbox: true,
    });

    store.setPdcaSnapshot(project.id, {
      taskId: 'pdca_a',
      stage: 'plan_pending',
      status: 'running',
      awaitingApproval: true,
    });

    const snapshot = readSnapshot(liriDir, project.id);
    expect(snapshot).toMatchObject({
      taskId: 'pdca_a',
      stage: 'plan_pending',
      status: 'running',
      awaitingApproval: true,
    });
  });

  it('未传 lastFailedAt 时保留旧值', () => {
    const { store, liriDir } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '快照保留',
      delaySandbox: true,
    });

    const failedAt = new Date().toISOString();
    store.setPdcaSnapshot(project.id, {
      taskId: 'pdca_a',
      stage: 'execute',
      lastFailedAt: failedAt,
    });
    expect(readSnapshot(liriDir, project.id)?.lastFailedAt).toBe(failedAt);

    store.setPdcaSnapshot(project.id, {
      taskId: 'pdca_a',
      stage: 'review',
      status: 'running',
    });
    expect(readSnapshot(liriDir, project.id)?.lastFailedAt).toBe(failedAt);
  });
});

/**
 * P2-5 前置（2026-12-05）：项目完成状态持久化。
 *
 * `PATCH /v1/projects/:id { status }` 最终落到 `ProjectStore.update`；
 * 取消完成必须清掉 `completedAt`，避免“活跃项目仍带完成时间”。
 */
describe('ProjectStore.update 完成状态（P2-5）', () => {
  it('status=completed 写入 completedAt', () => {
    const { store } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '完成态',
      delaySandbox: true,
    });

    const updated = store.update(project.id, { status: 'completed' });
    expect(updated?.status).toBe('completed');
    expect(typeof updated?.completedAt).toBe('string');
  });

  it('status=active 清除 completedAt', () => {
    const { store } = createIsolatedStore();
    const project = store.create({
      workspaceId: 'default',
      name: '取消完成',
      delaySandbox: true,
    });

    store.update(project.id, { status: 'completed' });
    const updated = store.update(project.id, { status: 'active' });
    expect(updated?.status).toBe('active');
    expect(updated?.completedAt).toBeUndefined();
  });
});

/**
 * 列表契约（2026-12-05）：项目首页需要看到会话内创建的项目。
 * 项目在会话内创建时 `workspaceId` 可能是 `session_*`，旧实现按 `default` 过滤会漏列。
 */
describe('ProjectStore.reconcileSessionIds（工作区会话账本对账）', () => {
  it('保留既有顺序、追加缺失项、移除已不属于项目的项', () => {
    const { store, liriDir } = createIsolatedStore();
    const p1 = store.create({
      workspaceId: 'default',
      name: '项目一',
      sandboxPath: join(liriDir, 'p1'),
    });
    const p2 = store.create({
      workspaceId: 'default',
      name: '项目二',
      sandboxPath: join(liriDir, 'p2'),
    });
    store.attachSession(p1.id, 's-old');

    const first = store.reconcileSessionIds(
      new Map([
        [p1.id, ['s-new', 's-old']],
        [p2.id, ['s-p2']],
      ])
    );
    expect(store.listSessionIds(p1.id)).toEqual(['s-old', 's-new']);
    expect(store.listSessionIds(p2.id)).toEqual(['s-p2']);
    expect(first).toEqual({ updatedProjects: 2, attached: 2, detached: 0 });

    const second = store.reconcileSessionIds(new Map([[p1.id, ['s-old']]]));
    expect(store.listSessionIds(p1.id)).toEqual(['s-old']);
    expect(store.listSessionIds(p2.id)).toEqual([]);
    expect(second).toEqual({ updatedProjects: 2, attached: 0, detached: 2 });

    // 幂等：无变化不重复计数
    const third = store.reconcileSessionIds(new Map([[p1.id, ['s-old']]]));
    expect(third).toEqual({ updatedProjects: 0, attached: 0, detached: 0 });
  });
});

describe('ProjectStore.list 列表契约（2026-12-05）', () => {
  it('缺省 workspaceId ⇒ 返回全部项目（含 session_* 会话内项目）', () => {
    const { store } = createIsolatedStore();
    const d = store.create({
      workspaceId: 'default',
      name: '默认项目',
      delaySandbox: true,
    });
    const s = store.create({
      workspaceId: 'session_abc123',
      name: '会话内项目',
      delaySandbox: true,
    });

    const ids = store.list().map((p) => p.id);
    expect(ids).toContain(d.id);
    expect(ids).toContain(s.id);
  });

  it('显式 workspaceId ⇒ 仍按 workspace 过滤（旧链路兼容）', () => {
    const { store } = createIsolatedStore();
    const d = store.create({
      workspaceId: 'default',
      name: '默认项目',
      delaySandbox: true,
    });
    const s = store.create({
      workspaceId: 'session_abc123',
      name: '会话内项目',
      delaySandbox: true,
    });

    expect(store.list('default').map((p) => p.id)).toEqual([d.id]);
    expect(store.list('session_abc123').map((p) => p.id)).toEqual([s.id]);
  });
});

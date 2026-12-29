// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * LRO-06（2026-10-26 真机实测）／D4 后半：**会话工作区解析**守卫。
 *
 * 实测缺口：项目会话 metadata 只有 `projectId`、没有 `workspacePath` ⇒ 工具 cwd 回落到
 * `resolveProjectRoot()`（代码仓根）。本用例锁定的不变量：
 *   1. 绝对 `workspacePath` 优先（客户端/用户显式指定，历史语义不变）；
 *   2. 相对 `workspacePath`（存量"项目名"脏值）**不得**当 cwd ⇒ 继续按 projectId 解析；
 *   3. `projectId` ⇒ 项目 `sandboxPath`（用户项目目录）；解析失败/非绝对 ⇒ undefined（回落项目根）；
 *   4. 无 projectId 且无 workspacePath ⇒ undefined（无项目会话保持旧行为）。
 */
import { describe, it, expect } from 'bun:test';
import { isAbsolute, join } from 'node:path';
import {
  resolveSessionWorkspacePath,
  resolveRequestWorkspaceUpdate,
} from '../../src/chat/services/toolCwdScope.js';
// P0-2（2026-11-04）：根列表合并口径下沉 infra
import { mergeWorkspaceRoots } from '@openliri/infra/utils/toolContract/workspaceRoots';
import {
  getSessionWorkspaceRoots,
  registerWorkspacePathHost,
  resolveRegisteredSessionWorkspace,
} from '../../src/chat/manager/workspacePath.js';

// `isAbsolute()` 是**平台相关**的：`D:\…` 在 POSIX 上不是绝对路径。
// 本文件断言的是"绝对/相对"语义，因此夹具必须按当前平台构造，
// 否则 Windows 绿的用例会在 ubuntu/macOS 上全红（CI 实测）。
const IS_WIN = process.platform === 'win32';
const SANDBOX = IS_WIN
  ? 'C:\\Users\\csdnc\\Documents\\LiriProjects\\proj_1'
  : join('/home/csdnc/Documents/LiriProjects', 'proj_1');
const EXPLICIT = IS_WIN ? 'D:\\work\\my-project' : '/work/my-project';

function resolveWith(
  metadata: Record<string, unknown> | undefined,
  sandbox: Record<string, string | undefined> = { proj_1: SANDBOX }
): string | undefined {
  return resolveSessionWorkspacePath({
    metadata,
    getProjectSandboxPath: (id) => sandbox[id],
  });
}

describe('LRO-06：会话工作区解析优先级', () => {
  it('绝对 workspacePath 优先（即便有 projectId）', () => {
    expect(resolveWith({ workspacePath: EXPLICIT, projectId: 'proj_1' })).toBe(
      EXPLICIT
    );
  });

  it('无 workspacePath ⇒ 由 projectId 解析项目 sandboxPath', () => {
    expect(resolveWith({ projectId: 'proj_1' })).toBe(SANDBOX);
  });

  it('相对 workspacePath（存量项目名脏值）不当作 cwd ⇒ 仍按 projectId 解析', () => {
    expect(
      resolveWith({ workspacePath: 'super-mario-liri', projectId: 'proj_1' })
    ).toBe(SANDBOX);
  });

  it('projectId 未知 / sandboxPath 缺失 / 非绝对 ⇒ undefined（调用方回落项目根）', () => {
    expect(resolveWith({ projectId: 'proj_missing' })).toBeUndefined();
    expect(
      resolveWith({ projectId: 'proj_1' }, { proj_1: '' })
    ).toBeUndefined();
    expect(
      resolveWith({ projectId: 'proj_1' }, { proj_1: 'relative/sandbox' })
    ).toBeUndefined();
  });

  it('无 projectId 且无 workspacePath ⇒ undefined（无项目会话保持旧行为）', () => {
    expect(resolveWith({})).toBeUndefined();
    expect(resolveWith(undefined)).toBeUndefined();
  });
});

/**
 * BUG-B（2026-10-27，真机长程任务）：请求体 `workspace_path` 原本只进请求 metadata、
 * 不进会话 metadata ⇒ 工具 cwd 回落代码仓根（实测把产物写进仓库）。
 * 本用例锁定"请求值 ⇒ 会话 workspacePath"的落盘口径。
 */
describe('BUG-B：请求体 workspace_path 落到会话 metadata', () => {
  it('请求值绝对路径 + 会话无工作区 ⇒ 采用请求值', () => {
    expect(
      resolveRequestWorkspaceUpdate({
        requestWorkspacePath: EXPLICIT,
        sessionWorkspacePath: undefined,
      })
    ).toBe(EXPLICIT);
  });

  it('请求值与会话一致 ⇒ undefined（不重复写库）', () => {
    expect(
      resolveRequestWorkspaceUpdate({
        requestWorkspacePath: EXPLICIT,
        sessionWorkspacePath: EXPLICIT,
      })
    ).toBeUndefined();
  });

  it('请求值不同 ⇒ 以请求值为准（客户端当前显式选择）', () => {
    expect(
      resolveRequestWorkspaceUpdate({
        requestWorkspacePath: EXPLICIT,
        sessionWorkspacePath: SANDBOX,
      })
    ).toBe(EXPLICIT);
  });

  it('负向对照：相对路径 / 空值 / 非字符串 ⇒ 不更新', () => {
    for (const bad of ['super-mario-liri', '', 42, null, undefined]) {
      expect(
        resolveRequestWorkspaceUpdate({
          requestWorkspacePath: bad,
          sessionWorkspacePath: undefined,
        })
      ).toBeUndefined();
    }
  });
});

/**
 * P1（2026-11-04，方案 §3.6）：`resolveRoots` 的唯一实现 ——
 * 主根 + `metadata.workspaceRoots`（审批追加）→ 去重后的根列表。
 *
 * 权限层（`auto-local` 边界）与执行前严格边界共用这一份结果；此前两者各写一份口径
 * （权限层只读单根、执行前才是多根），同一会话会出现"写第二根"被判越界的矛盾。
 */
describe('P1：工作区根列表（resolveRoots）', () => {
  const SECOND = IS_WIN ? 'E:\\shared\\libs' : '/shared/libs';

  it('主根恒在首位，审批追加根依次在后', () => {
    expect(mergeWorkspaceRoots(EXPLICIT, [SECOND])).toEqual([EXPLICIT, SECOND]);
  });

  it('去重按"去尾斜杠 + 小写"（Windows 大小写不敏感；同一根不重复出现）', () => {
    const withSlash = `${EXPLICIT}${IS_WIN ? '\\' : '/'}`;
    expect(mergeWorkspaceRoots(EXPLICIT, [withSlash, SECOND, SECOND])).toEqual([
      EXPLICIT,
      SECOND,
    ]);
  });

  it('大小写归一只作用于 Windows 路径；POSIX 不同大小写根均保留（#1882）', () => {
    const original = process.platform;
    try {
      Object.defineProperty(process, 'platform', {
        value: 'linux',
        configurable: true,
      });
      expect(mergeWorkspaceRoots('/Work/A', ['/work/a', '/Work/A'])).toEqual([
        '/Work/A',
        '/work/a',
      ]);
      Object.defineProperty(process, 'platform', {
        value: 'win32',
        configurable: true,
      });
      expect(
        mergeWorkspaceRoots('C:\\Work\\A', ['c:\\work\\a', 'C:\\Work\\A'])
      ).toEqual(['C:\\Work\\A']);
    } finally {
      Object.defineProperty(process, 'platform', {
        value: original,
        configurable: true,
      });
    }
  });

  it('脏值（非字符串 / 空串 / 空白）被过滤；无主根 ⇒ 只剩追加根', () => {
    expect(
      mergeWorkspaceRoots(undefined, [SECOND, '', '   ', 42, null])
    ).toEqual([SECOND]);
    expect(mergeWorkspaceRoots(undefined, undefined)).toEqual([]);
    expect(mergeWorkspaceRoots(undefined, 'not-an-array')).toEqual([]);
  });

  it('会话宿主入口：projectId 派生的主根同样在列（与工具 cwd 同源）', () => {
    const roots = getSessionWorkspaceRoots(
      {
        getSession: () =>
          ({
            metadata: { projectId: 'proj_1', workspaceRoots: [SECOND] },
          }) as never,
        // 预置 store 缓存 ⇒ 走注入的 sandboxPath（不碰真实 ProjectStore / 磁盘）
        projectSandboxStoreRef: {
          current: {
            get: (id: string) =>
              id === 'proj_1' ? { sandboxPath: SANDBOX } : undefined,
          },
        },
      },
      'sess-roots'
    );
    expect(roots).toEqual([SANDBOX, SECOND]);
  });

  it('会话宿主入口：无 sessionId / 无元数据 ⇒ 空列表（不造默认根）', () => {
    const host = {
      getSession: () => undefined,
      projectSandboxStoreRef: {},
    };
    expect(getSessionWorkspaceRoots(host, undefined)).toEqual([]);
    expect(getSessionWorkspaceRoots(host, 'sess-none')).toEqual([]);
  });
});

/**
 * 2026-11-10：**裸会话**（无显式工作区 / 无 projectId）也要给模型"相对路径基准"。
 *
 * 真机：裸会话的系统提示里没有工作区段 ⇒ 模型按代码仓习惯写绝对路径，越界写被确认拦下。
 * 口径与 `resolveToolCwd` 的"无会话工作区"分支一致：编译版 = 会话目录，开发版 = 项目根；
 * **只算路径，不建目录**（提示词组装无副作用）；会话未加载 ⇒ 不猜。
 */
describe('裸会话提示基准（2026-11-10）', () => {
  const bare = { id: 'sess_bare', metadata: {} } as never;
  const explicit = {
    id: 'sess_explicit',
    metadata: { workspacePath: EXPLICIT },
  } as never;

  registerWorkspacePathHost({
    getSession: (id) =>
      id === 'sess_bare' ? bare : id === 'sess_explicit' ? explicit : undefined,
    projectSandboxStoreRef: {},
  });

  it('显式工作区优先（与工具 cwd 同源）', () => {
    expect(resolveRegisteredSessionWorkspace('sess_explicit')).toBe(EXPLICIT);
  });

  it('裸会话 ⇒ 给出非空绝对基准（开发版=项目根；编译版=会话目录）', () => {
    const value = resolveRegisteredSessionWorkspace('sess_bare');
    expect(typeof value).toBe('string');
    expect(isAbsolute(value ?? '')).toBe(true);
  });

  it('会话未加载 / 无 sessionId ⇒ undefined（不猜磁盘状态）', () => {
    expect(resolveRegisteredSessionWorkspace('sess_missing')).toBeUndefined();
    expect(resolveRegisteredSessionWorkspace()).toBeUndefined();
  });
});

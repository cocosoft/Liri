/**
 * project 对 **workspace 存储值入口**的推送注入端口（2026-12-01，packages 独立化 P2）
 *
 * **为什么需要**：`ProjectItemStore` / `ProjectStore` / `WorkItemStore` 都在 `app/src/workspace`
 * （持久化 + DB + 身份作用域），`packages/project` 的隐式引擎 / 需求追踪 / 迁移服务需要它们，
 * 直接 import 会让 project 反向依赖 app/src ⇒ 包无法独立编译。
 *
 * **注入方式**：实现由 app 组合根在启动期推送注册
 * （`app/src/entrypoints/spiWiring.ts`；测试由 `app/bunfig.toml` preload 注册）。
 * 本包只保留**结构契约**，不 import 任何 app 值。
 *
 * 未注册时 {@link getProjectWorkspacePorts} **抛错**（fail-closed）；调用点已有 try/catch
 * 的降级路径（如需求证据读取）不受影响（CS03 / AR-3）。
 */

/** 条目读取面的最小结构（`ProjectItem` 直接满足） */
export interface ProjectItemRecordLike {
  id?: string;
  type?: string;
  requirementId?: string;
  sessionId?: string;
  messageId?: string;
  workItemId?: string;
  assignmentId?: string;
  title: string;
  content: string;
}

/** 条目写入面的最小结构（`ProjectItem` 的必填字段 + 可选 type） */
export interface ProjectItemWriteInput {
  id: string;
  projectId: string;
  kind: 'context' | 'artifact';
  /** 条目子类型（上下文为 `ProjectContextType`，产物为 `'artifact'` 等，故用 string） */
  type?: string;
  domain?: string;
  requirementId?: string;
  sessionId?: string;
  messageId?: string;
  workItemId?: string;
  assignmentId?: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

/** 项目条目存储的结构面（app 的 `ProjectItemStore` 直接满足） */
export interface ProjectItemStoreLike {
  initialize(): Promise<void>;
  list(kind: 'context' | 'artifact'): Promise<ProjectItemRecordLike[]>;
  upsert(item: ProjectItemWriteInput): Promise<unknown>;
  close(): Promise<void>;
}

/** 项目记录的最小结构（app 的 `Project` 直接满足） */
export interface ProjectRecordLike {
  id: string;
  name: string;
  description?: string;
  /** 2026-12-10（P0）：`tool-workspace` 的文件工具需要它做边界校验 */
  sandboxPath?: string;
  createdAt: string;
  updatedAt: string;
}

/** 项目存储的结构面（app 的 `ProjectStore` 直接满足；只列迁移/工具实际使用的方法） */
export interface ProjectStoreLike {
  get(id: string): ProjectRecordLike | null;
  create(input: {
    id?: string;
    workspaceId: string;
    name: string;
    description?: string;
    sandboxPath?: string;
    delaySandbox?: boolean;
  }): ProjectRecordLike;
}

export interface ProjectWorkspacePorts {
  /** 构造项目条目存储（`dataDir` 缺省 ⇒ 与 app 一致走默认数据目录） */
  createProjectItemStore(
    projectId: string,
    dataDir?: string
  ): ProjectItemStoreLike;
  /** 构造项目存储（工作项存储由组合根内部装配，调用方无需可见） */
  createProjectStore(dataDir: string): ProjectStoreLike;
}

let ports: ProjectWorkspacePorts | undefined;

/** 组合根注册（app 启动期一次性调用；传 `undefined` 可清除，供测试） */
export function registerProjectWorkspacePorts(
  next: ProjectWorkspacePorts | undefined
): void {
  ports = next;
}

/**
 * 取 workspace 存储端口；未注册 ⇒ 抛错（fail-closed）。
 *
 * 调用点要么在 try/catch 内（降级已被显式处理），要么处于 app 启动后的热路径
 * （此时组合根已完成注册）。
 */
export function getProjectWorkspacePorts(): ProjectWorkspacePorts {
  if (!ports) {
    throw new Error(
      '[project] workspace 存储端口未注册：请在 app 启动期调用 registerProjectWorkspacePorts(...)'
    );
  }
  return ports;
}

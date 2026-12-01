/**
 * 项目上下文条目 —— 纯类型定义
 *
 * 2026-12-01（packages 独立化 P2）：自 `app/src/workspace/types.ts` 下沉 `shared/`。
 * 动机：`packages/project` 的 `ProjectContextService` / `ImplicitEngineHook` 只读这两个
 * **纯类型**，却要反向 `import '@modules/workspace/types'`（app/src）⇒ 包无法独立编译。
 * app 侧按原路径**再导出**，消费者零改动。
 */

/** 项目上下文类型（映射到 rules.md ### [type] 标记） */
export type ProjectContextType =
  | 'goal'
  | 'scope'
  | 'constraint'
  | 'requirement'
  | 'knowledge';

/** 项目上下文条目（从 rules.md 解析的结构化视图） */
export interface ProjectContext {
  /** 上下文类型对应的 type 标记 */
  type: ProjectContextType;
  /** 条目内容 */
  content: string;
  /** 所属领域（rules.md 的 ## 节标题） */
  domain?: string;
  /** 来源行号 */
  line: number;
}

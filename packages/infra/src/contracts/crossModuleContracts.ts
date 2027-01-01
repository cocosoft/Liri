/**
 * #2912：跨模块隐式契约的可执行断言。
 *
 * 把仅存在于注释/历史修复中的约定下沉为 precond/run-time assertion；
 * 默认在开发/测试环境 fail-fast（抛 ContractViolationError），生产调用方可仅记录告警。
 */
import { FILE_READ_TOOL_NAMES } from '../constants/toolKinds';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/kernel/errors.js';

export class ContractViolationError extends AppError {
  constructor(
    public readonly contract: string,
    public readonly field: string,
    message: string
  ) {
    super(
      `[contract:${contract}] ${field}: ${message}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH
    );
    this.name = 'ContractViolationError';
  }
}

/** 读取复用契约：分页参数会改变返回内容，必须禁止复用 */
export const READ_REUSE_PAGINATION_KEYS = [
  'offset',
  'limit',
  'page',
  'pageRange',
] as const;

export function isPaginatedReadInput(input: Record<string, unknown>): boolean {
  return READ_REUSE_PAGINATION_KEYS.some((key) => input[key] !== undefined);
}

/** 断言：带分页参数的读取不得被视为可复用整文件读取 */
export function assertReadReuseNotPaginated(
  input: Record<string, unknown>
): void {
  if (!isPaginatedReadInput(input)) return;
  throw new ContractViolationError(
    'read-reuse-pagination',
    'page/pageRange/offset/limit',
    '分页读取的返回内容与页码绑定，禁止进入整文件读取复用缓存'
  );
}

/**
 * 工具入参键对齐契约：FILE_READ_TOOL_NAMES 必须只包含使用 `file_path` 的整文件读取工具；
 * `read_project_file` 使用 relativePath 且依赖项目工作区，不得被误纳入。
 */
export function assertFileReadToolInputAlignment(): void {
  const allowed = new Set(['file_read']);
  for (const tool of FILE_READ_TOOL_NAMES) {
    if (!allowed.has(tool)) {
      throw new ContractViolationError(
        'file-read-tool-input-key',
        String(tool),
        '仅 file_path 整文件读取工具可进入 FILE_READ_TOOL_NAMES；relativePath 工具需独立解析工作区'
      );
    }
  }
}

/** 侧边对话使用判定契约：usage 查询类型必须覆盖事件消费/消息产出类型 */
export function assertSideChatUsageEventCoverage(
  usageTypes: readonly string[]
): void {
  const required = ['turn/start', 'user/message', 'assistant/text'];
  for (const type of required) {
    if (!usageTypes.includes(type)) {
      throw new ContractViolationError(
        'sidechat-usage-event-coverage',
        type,
        'usage 查询必须覆盖会改变 sidechat 占用判定的关键事件类型'
      );
    }
  }
}

export interface ContractCheck {
  name: string;
  run: () => void;
}

export const CROSS_MODULE_CONTRACTS: readonly ContractCheck[] = [
  {
    name: 'read-reuse-pagination',
    run: () => {
      let rejected = false;
      try {
        assertReadReuseNotPaginated({
          file_path: '/tmp/a.pdf',
          pageRange: '2',
          page: 3,
        });
      } catch (err) {
        if (err instanceof ContractViolationError) rejected = true;
        else throw err;
      }
      if (!rejected) {
        throw new ContractViolationError(
          'read-reuse-pagination',
          'page/pageRange',
          '契约自检失败：带分页参数的读取必须被拒绝'
        );
      }
    },
  },
  {
    name: 'file-read-tool-input-key',
    run: () => assertFileReadToolInputAlignment(),
  },
];

/** 运行全部跨模块契约；失败聚合抛出，供启动/测试 fail-fast 使用 */
export function runCrossModuleContracts(): void {
  const failures: ContractViolationError[] = [];
  for (const contract of CROSS_MODULE_CONTRACTS) {
    try {
      contract.run();
    } catch (err) {
      if (err instanceof ContractViolationError) failures.push(err);
      else throw err;
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.map((failure) => failure.message).join('\n'));
  }
}

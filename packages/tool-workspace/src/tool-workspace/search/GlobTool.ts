import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
/**
 * Glob 工具
 *
 * 使用纯 Node.js 实现的 glob 匹配，无外部依赖，
 * 避免 bun build --compile 打包时 npm 包不可用的问题。
 */

import { BaseTool } from '@openliri/tool-base';
import { ToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { ToolParam, ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import {
  PermissionResult,
  createAllowResult,
} from '@openliri/infra/utils/toolContract/PermissionResult';
import { ToolValidationResult } from '@openliri/infra/utils/toolContract/Tool';
import {
  createSuccessResult,
  createFailureResult,
  checkPathAccessibility,
  getToolBaseDir,
  resolveFilePath,
} from '@openliri/tool-base/utils/ToolUtils';
import { globAsync } from '../GlobTool/GlobTool';
import { z } from 'zod';

import { getLogger } from '@openliri/infra/monitoring';
const logger = getLogger('tools:search:GlobTool');

export class GlobTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.glob;
  description =
    '查找匹配指定模式的文件与目录（按路径模式；目录结果以路径分隔符结尾）。**递归要显式写 `**/`**：pattern 不含 `**/` 时只在 path 当层匹配（`*.ts` 不递归，`**/*.ts` 才递归）。不确定目录里有什么时，先用 `**/*` 或 `*` 探测，再按名精确匹配。';

  override tags = [ToolTag.FILE, ToolTag.READ];

  /**
   * 出参契约（P1-3 A 档，2026-09-28）。
   *
   * ⚠️ **刻意不复用** `tools/GlobTool/schemas.ts` 的 `GlobOutputSchema` —— 实测两者**不匹配**：
   * 该 schema 描述的是**内层** `globAsync()` 的返回值（`{ filenames, durationMs, numFiles, truncated }`），
   * 而本工具（Tool 出口）的 `data` **只取 `filenames`**（见 `createSuccessResult(result.filenames, …)`）。
   * 若强行接上，**每次调用都会校验失败**（属"schema 与工具出口的契约漂移"，已登记待收口）。
   * 故此处按**真实出口**声明：`data` 为**字符串数组**。
   */
  outputSchema = z.array(z.string());

  /**
   * U-03（2026-10-19）：模型可见出参结构 —— `data` 为**字符串数组**，
   * 故使用 `type: 'array'`（`ToolSchema.output_schema` 已放宽支持数组出参）。
   */
  override outputJsonSchema = {
    type: 'array',
    items: {
      type: 'string',
      description: '匹配到的文件或目录路径（目录以路径分隔符结尾）',
    },
    description: '匹配到的文件/目录路径列表（无匹配时为空数组）',
  };

  params: ToolParam[] = [
    {
      name: 'pattern',
      type: 'string',
      description: 'Glob 匹配模式',
      required: true,
      example: '**/*.ts',
    },
    {
      name: 'path',
      type: 'string',
      description: '要搜索的目录',
      required: false,
      default: '.',
      example: '.',
    },
  ];

  override aliases = ['find', 'files'];
  searchTips = ['glob', 'find', 'files', 'pattern'];

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult<unknown>> {
    const startTime = Date.now();
    try {
      const pattern = input.pattern as string;
      // 2026-10-31（真机 app.log 取证）：相对路径此前一律按**进程 cwd** 解析。LRO 步骤的
      // `context.options.cwd` 是任务工作区（`~/.pyapp/workspaces/<taskId>`），模型按提示传
      // `path: "output"` 却被解析到代码仓根 ⇒ `搜索目录不存在: E:\…\output`（单窗口 100+ 次，
      // 模型反复重试直至触发 IO 循环拦截）。相对路径必须相对**工具上下文 cwd** 解析。
      const baseDir = getToolBaseDir(context);
      const searchPath = resolveFilePath(
        (input.path as string) || baseDir || process.cwd(),
        baseDir ?? process.cwd()
      );

      const pathCheck = checkPathAccessibility(searchPath, '搜索目录');
      if (!pathCheck.accessible) {
        const msg = `${pathCheck.reason}${pathCheck.suggestions?.length ? `\n建议: ${pathCheck.suggestions.join('; ')}` : ''}`;
        // §8（2026-12-01）：此前该出口无 failureKind ⇒ 事件层空归因（历史 4 条）。
        // 归 `not_found`；保留失败形态（本工具出参 schema 是文件名数组）。
        return createFailureResult(msg, {
          failureKind: 'not_found',
          executionTime: Date.now() - startTime,
        });
      }

      const result = await globAsync(pattern, searchPath);

      // G2：模式无效必须以 failure 形式明确区分于「无匹配文件」（后者为 success +(空)）
      if (result.invalidPattern) {
        return createFailureResult(
          `glob 模式无效，无法解析: "${result.invalidPattern}"（此为模式错误，非「未找到文件」）`,
          { executionTime: result.durationMs, failureKind: 'tool_error' }
        );
      }

      return createSuccessResult(result.filenames, {
        executionTime: result.durationMs,
        output: result.filenames.join('\n') || '(空)',
      });
    } catch (error: unknown) {
      return createFailureResult(
        error instanceof Error ? error.message : String(error),
        {
          executionTime: Date.now() - startTime,
          // §8（2026-12-01）：执行异常必须归类，避免事件层空归因
          failureKind: 'tool_error',
        }
      );
    }
  }

  override isReadOnly(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return true;
  }

  override validateInput(input: Record<string, unknown>): ToolValidationResult {
    if (!input.pattern || typeof input.pattern !== 'string') {
      return {
        result: false,
        message: 'pattern is required and must be a string',
      };
    }
    return { result: true };
  }

  override async checkPermissions(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<PermissionResult> {
    return createAllowResult(input);
  }

  /**
   * 检查是否为搜索或列出命令
   */
  override isSearchOrReadCommand(input: Record<string, unknown>): {
    isSearch: boolean;
    isRead: boolean;
    isList?: boolean;
  } {
    return { isSearch: true, isRead: false, isList: true };
  }
}

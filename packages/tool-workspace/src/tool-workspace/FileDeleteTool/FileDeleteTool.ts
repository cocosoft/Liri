// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * FileDeleteTool — 删除单个工作区文件（与 file_write/file_edit 对称的删除能力）。
 *
 * 安全边界：仅删除普通文件（不递归删除目录）；路径解析/权限闸/边界检查与
 * file_write 同源（`resolveFilePath` + 写路径闸 + 审批指纹按归一化路径）。
 */
import * as fs from 'fs';
import { TOOL_NAME_CONSTANTS } from '@openliri/infra/constants/toolNameConstants';
import { ToolTag } from '@openliri/infra/utils/toolContract/Tool';
import type {
  ToolParam,
  ToolUseContext,
  ToolResult,
  ToolCallProgress,
} from '@openliri/infra/utils/toolContract/Tool';
import { BaseTool } from '@openliri/tool-base';
import {
  getToolBaseDir,
  resolveFilePath,
} from '@openliri/tool-base/utils/ToolUtils';
import { createToolResult } from '@openliri/infra/utils/toolContract/ToolResult';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
  handleError,
} from '@openliri/infra/error';
import { normalizeApprovalPath } from '@openliri/infra/permission';
import { resolveIsolatedFileTarget } from '../utils/isolatedFileIo';
import { invalidateGrepSearchCache } from '../GrepTool/GrepTool';

export class FileDeleteTool extends BaseTool {
  name = TOOL_NAME_CONSTANTS.file_delete;
  description =
    '删除单个文件（与 file_write 对称）。路径解析：绝对路径按原样使用；相对路径解析到会话工作目录。' +
    '仅支持普通文件，不支持目录删除；受保护路径 / 越界路径由权限闸与审批控制。';

  override tags = [ToolTag.FILE, ToolTag.WRITE];
  override sandboxLevel = 'file-io' as const;
  override searchHint = 'Delete a single file';
  override maxResultSizeChars = 4000;
  override outputJsonSchema = {
    type: 'string',
    description: '删除回执（含实际删除的绝对路径）；失败为错误说明',
  };

  params: ToolParam[] = [
    {
      name: 'file_path',
      type: 'string',
      description:
        '要删除的文件路径。绝对路径按原样使用；相对路径解析到会话工作目录。仅支持普通文件（不支持目录）。',
      required: true,
    },
  ];

  override isReadOnly(): boolean {
    return false;
  }

  override isDestructive(): boolean {
    return true;
  }

  override isConcurrencySafe(): boolean {
    return false;
  }

  approvalFingerprint(input: Record<string, unknown>): string {
    return `${this.name}:${normalizeApprovalPath(input.file_path)}`;
  }

  override getPath(input: Record<string, unknown>): string {
    return (input.file_path as string) || '';
  }

  override preparePermissionMatcher(
    input: Record<string, unknown>
  ): Promise<(pattern: string) => boolean> {
    const filePath = (input?.file_path as string) || '';
    return Promise.resolve((pattern: string) => {
      const regex = new RegExp(
        `^${pattern.replace(/\*/g, '.*')}$`
      );
      return regex.test(filePath);
    });
  }

  override userFacingName(input?: Partial<Record<string, unknown>>): string {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Delete: ${filePath}` : this.name;
  }

  override getActivityDescription(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Deleting file: ${filePath}` : null;
  }

  override getToolUseSummary(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const filePath = (input?.file_path as string) || '';
    return filePath ? `Delete file: ${filePath}` : null;
  }

  override toAutoClassifierInput(input: Record<string, unknown>): unknown {
    return (input?.file_path as string) || '';
  }

  override async execute(
    input: Record<string, unknown>,
    context: ToolUseContext,
    onProgress?: ToolCallProgress<any>
  ): Promise<ToolResult<unknown>> {
    try {
      if (
        typeof input.file_path !== 'string' ||
        input.file_path.trim() === ''
      ) {
        const msg = '参数 file_path 必须是非空字符串（要删除的文件路径）';
        return createToolResult(msg, {
          success: false,
          error: msg,
          failureKind: 'tool_error',
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      const baseDir = getToolBaseDir(context);
      const resolvedPath = resolveFilePath(input.file_path, baseDir);
      const isolated = resolveIsolatedFileTarget(resolvedPath);
      if (isolated) {
        throw new AppError(
          '当前隔离工作区暂不支持 file_delete（仅本地工作区支持删除文件）',
          ErrorCategory.EXECUTION,
          ErrorSeverity.HIGH,
          'FILE_DELETE_ISOLATED_UNSUPPORTED'
        );
      }

      if (!fs.existsSync(resolvedPath)) {
        const msg = `文件不存在，无法删除: ${resolvedPath}`;
        return createToolResult(msg, {
          success: false,
          error: msg,
          failureKind: 'not_found',
          newMessages: [{ role: 'system', content: msg }],
        });
      }
      const st = fs.lstatSync(resolvedPath);
      if (st.isDirectory()) {
        const msg = `file_delete 仅支持删除普通文件，不支持目录: ${resolvedPath}`;
        return createToolResult(msg, {
          success: false,
          error: msg,
          failureKind: 'tool_error',
          newMessages: [{ role: 'system', content: msg }],
        });
      }
      if (!st.isFile() && !st.isSymbolicLink()) {
        const msg = `目标不是普通文件，无法删除: ${resolvedPath}`;
        return createToolResult(msg, {
          success: false,
          error: msg,
          failureKind: 'tool_error',
          newMessages: [{ role: 'system', content: msg }],
        });
      }

      fs.unlinkSync(resolvedPath);
      invalidateGrepSearchCache();
      onProgress?.({
        toolUseID: 'file-delete-tool',
        data: {
          type: 'file_delete',
          filePath: resolvedPath,
          isRunning: false,
          isComplete: true,
        },
      });
      return createToolResult(
        `File deleted successfully: ${resolvedPath}`,
        {
          newMessages: [
            {
              role: 'system',
              content: `Successfully deleted file: ${resolvedPath}`,
            },
          ],
        }
      );
    } catch (error) {
      handleError(error, {
        module: 'tools:FileDeleteTool',
        action: 'execute',
      });
      const msg = error instanceof Error ? error.message : String(error);
      return createToolResult(msg, {
        success: false,
        error: msg,
        failureKind: 'tool_error',
        newMessages: [{ role: 'system', content: `Error: ${msg}` }],
      });
    }
  }
}

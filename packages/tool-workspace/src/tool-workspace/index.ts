// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/tool-workspace` 公共出口 —— 工作区 / 文件系统域。
 *
 * - `enter_worktree` / `exit_worktree`：Git worktree 进出；
 * - `create_project` / `read_project_file` / `write_project_file`：项目与项目文件；
 * - `read_vfs` / `write_vfs` / `list_vfs` / `stat_vfs`：VFS 挂载点读写；
 * - `families/`：vfs / worktree 两个同资源族工具。
 *
 * 注册动作（`builtinToolRegistry`）仍在 app：本包只提供工具实现。
 */

export { EnterWorktreeTool } from './EnterWorktreeTool/EnterWorktreeTool';
export { EnterWorktreeOutputSchema } from './EnterWorktreeTool/schemas';
export { ExitWorktreeTool } from './ExitWorktreeTool/ExitWorktreeTool';
export { ExitWorktreeOutputSchema } from './ExitWorktreeTool/schemas';
export { CreateProjectTool } from './CreateProjectTool/CreateProjectTool';
export { resolveProjectIdentity } from './CreateProjectTool/projectName';
export {
  ReadProjectFileTool,
  resetReadProjectFileStoresForTest,
} from './ReadProjectFileTool/ReadProjectFileTool';
export { WriteProjectFileTool } from './WriteProjectFileTool/WriteProjectFileTool';
export { ReadVfsTool } from './ReadVfsTool/ReadVfsTool';
export { WriteVfsTool } from './WriteVfsTool/WriteVfsTool';
export { ListVfsTool } from './ListVfsTool/ListVfsTool';
export { StatVfsTool } from './StatVfsTool/StatVfsTool';
export { createVfsFamilyTool } from './families/VfsFamilyTool';
export { createWorktreeFamilyTool } from './families/WorktreeFamilyTool';
// 2026-12-09 工具层拆包扫尾（P2）：文件读写 / 搜索域下沉
export {
  FileReadTool,
  isFileReadAutoIngestEnabled,
  readFile,
  addLineNumbers,
  resolvePdfPageRange,
  // 2026-12-13（方案 §8 第 7 步）：`file_read` 的通道纠偏（图片 / 无文本层格式 / 空转换）
  resolveFileReadChannelHint,
  emptyConversionHint,
  MAX_PDF_PAGES_PER_READ,
  type FileReadChannel,
  type FileReadInput,
  type FileReadResult,
} from './FileReadTool/FileReadTool';
export {
  FileWriteTool,
  writeFile,
  isArtifactOutputPath,
  type FileWriteInput,
  type FileWriteResult,
} from './FileWriteTool/FileWriteTool';
export {
  FILE_WRITE_TOOL_NAME,
  getWriteToolDescription,
} from './FileWriteTool/prompt';
export { FileDeleteTool } from './FileDeleteTool/FileDeleteTool';
export {
  FileEditTool,
  editFile,
  FILE_EDIT_MAX_ARG_BYTES,
  FILE_EDIT_MAX_PATCH_BYTES,
  type FileEditInput,
  type FileEditResult,
} from './FileEditTool/FileEditTool';
export {
  FILE_EDIT_TOOL_NAME,
  getEditToolDescription,
} from './FileEditTool/prompt';
export {
  GrepTool,
  invalidateGrepSearchCache,
  buildEmptyResultDiagnostic,
  buildMissingSearchPathHint,
} from './GrepTool/GrepTool';
export {
  grep,
  grepAsync,
  type GrepOptions,
  type GrepResult,
  type GrepOutputMode,
} from './GrepTool/grep';
export {
  GREP_TOOL_NAME,
  getDescription as grepDescription,
} from './GrepTool/prompt';
export {
  GrepInputSchema,
  GrepOutputSchema,
  GrepOutputJsonSchema,
  validateGrepInput,
  type GrepInputType,
  type GrepOutputType,
  type GrepOutputModeType,
} from './GrepTool/schemas';
export { GlobTool } from './search/GlobTool';
export { glob, globAsync, type GlobResult } from './GlobTool/GlobTool';
export {
  findBasenameCandidates,
  formatMissingPathCandidateHint,
  type MissingPathCandidateOptions,
} from './utils/missingPathCandidates';
export {
  resolveIsolatedFileTarget,
  type IsolatedFileTarget,
} from './utils/isolatedFileIo';
export {
  setNativeReadFileLoader,
  getNativeReadFileBridge,
  type NativeReadFileBridge,
} from './utils/nativeRead';

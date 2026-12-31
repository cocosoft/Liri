/**
 * `office:edit` 工具（T1-3，2026-12-19；阶段 2 增强 2026-12-25）
 *
 * 方案 C：复用本机 officecli 的局部编辑能力（get/query/set/add/remove/move/swap/
 * view/validate/batch），**不**用 Markdown 重建假装编辑。
 *
 * 契约：
 * - 定位方式：docx `/body/p[1]`、pptx `/slide[1]/shape[2]`、xlsx `/Sheet1/A1`（1-based）；
 *   props 为 key=value，经 `--prop` 数组直传（不经过 shell）；
 * - 保存模式 `save_mode`：
 *   - `copy`（默认）：先复制原文件到输出目录 `<name>-edited.<ext>`，仅编辑副本；
 *     原文件永不修改；`output_path` 可覆盖（仅允许输出目录或源文件同目录）；拒绝覆盖原文件；
 *   - `overwrite`：仅允许覆盖全局输出目录或会话工作区内的源文件，必须经审批
 *     （`requireApproval`），批准后先写多级历史备份再原子写回；
 * - 并发版本校验：执行前记录源文件 `(size, mtimeMs, sha256)`，保存前复检；不一致失败
 *   `file_changed`（不覆盖、不半写）；
 * - 原子写与历史：写入经 `ExecutionGuardian.guardedWrite`（同目录临时文件 + 原子重命名）；
 *   备份落 `<output>/.office-history/<sessionId>/<timestamp>-<filename>` + `manifest.json`；
 * - 变更差异：优先 officecli `view text` 前后对比（文本级），不可比时退化 `coarse` 元数据摘要；
 *   工具结果返回 `{ file, filePath, changeSummary, diffRef? }`；
 * - 校验与失败回退：变更类操作后执行 save + `validateOoxmlBuffer` 结构校验；
 *   任一步失败清理临时文件（原文件/旧副本不动）并返回结构化错误；
 * - 缺 officecli / 非 docx/xlsx/pptx ⇒ 明确失败（env_unavailable / tool_error），不假成功。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isPathWithin, resolveOutputDir } from '@openliri/infra/environment';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import { buildDocumentVisualCheckHint } from '@openliri/infra/media/doc/visualCheckHint';
import { renderGeneratedDocumentVisualCheck } from '@openliri/infra/media/doc/documentVisualCheck';
import {
  getActiveTaskId,
  isToolCallApproved,
} from '@openliri/infra/permission';
import type {
  Tool,
  ToolParam,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolExecutionStatus,
  type ToolFailureKind,
} from '@openliri/infra/utils/toolContract/ToolResult';
import {
  isOfficeCLIAvailable,
  runOfficeCLI,
} from '../detection/OfficeCLIClient';
import { ExecutionGuardian } from '../execution/ExecutionGuardian';
import { resolveOfficeHistoryRoot } from '../execution/OfficeHistoryStore';
import {
  assertFileUnchanged,
  captureFileFingerprint,
  OfficeFileChangedError,
  sha256OfBuffer,
} from '../execution/FileFingerprint';
import {
  buildOfficeChangeSummary,
  formatOfficeChangeSummary,
  type OfficeChangeSummary,
} from './OfficeEditDiff';
import {
  applyNativeOfficeEdit,
  checkNativeOfficeEditSupported,
  setXlsxCellFormula,
} from './NativeOfficeEdit';
import { fillOfficeTemplate } from '../template/OfficeTemplateFiller';
import { setOfficeDocumentMetadata } from './OfficeDocumentProperties';
import { applyOfficeStructureEdit } from './OfficeLayoutAndStructureEdit';
import { formatDocxParagraph } from './OfficeTextFormattingEdit';
import {
  mergeXlsxCells,
  setXlsxAutoFilter,
  setXlsxColumnWidth,
  setXlsxFreezePanes,
  setXlsxHideColumns,
  setXlsxHideRows,
  setXlsxRowHeight,
  unmergeXlsxCells,
} from './OfficeSheetLayoutEdit';
import { addPptxSlide, duplicatePptxSlide } from './OfficePptxDuplicate';
import { duplicatePptxShape } from './OfficePptxShapeDuplicate';
import { setPptxSlideNotes } from './OfficePptxNotes';
import { formatPptxShape } from './OfficePptxFormattingEdit';
import { formatXlsxCells } from './OfficeSpreadsheetFormatting';
import { clearXlsxRange } from './OfficeSheetClearRange';
import { formatDocxTableCell } from './OfficeDocxTableCellFormat';
import { formatDocxTable } from './OfficeDocxTableFormat';
import { setXlsxSheetTabColor } from './OfficeSheetTabColor';
import { setDocxTableRowHeight } from './OfficeDocxTableRowHeight';
import { setXlsxSheetVisibility } from './OfficeSheetVisibility';
import { setXlsxSheetView } from './OfficeSheetViewEdit';
import { setXlsxSheetPageSetup } from './OfficeSheetPageSetup';
import { setXlsxDataValidation } from './OfficeSheetDataValidation';
import { setXlsxSheetProtection } from './OfficeSheetProtection';
import { addPptxShape } from './OfficePptxShapeAdd';
import { reorderPptxShape } from './OfficePptxShapeOrder';
import { setPptxSlideHidden } from './OfficePptxSlideVisibility';
import { setPptxSlideTransition } from './OfficePptxSlideTransition';
import { deleteXlsxRows, insertXlsxRows } from './OfficeSheetRowStructureEdit';
import {
  deleteXlsxColumns,
  insertXlsxColumns,
} from './OfficeSheetColumnStructureEdit';
import {
  addDocxTableColumn,
  addDocxTableRow,
  insertDocxTable,
  removeDocxTableColumn,
  removeDocxTableRow,
} from './OfficeDocxTableEdit';
import { insertDocxPageBreak } from './OfficeDocxPageBreakEdit';
import {
  setPptxSlideBackground,
  setPptxSlideSize,
} from './OfficePptxLayoutEdit';
import { setDocxHeaderFooter } from './OfficeDocxHeaderFooter';
import {
  mergeDocxTableCells,
  unmergeDocxTableCells,
} from './OfficeDocxTableCellMerge';
import { extractDocument } from '@openliri/infra/media/doc/documentReadService';

const EDIT_FORMATS = new Set(['.docx', '.xlsx', '.pptx']);
const EDIT_OPS = [
  'get',
  'query',
  'set',
  'add',
  'remove',
  'move',
  'swap',
  'validate',
  'view',
  'batch',
  'find_replace',
  'fill_template',
  'set_metadata',
  'page_setup',
  'add_sheet',
  'rename_sheet',
  'delete_sheet',
  'slide_delete',
  'slide_reorder',
  'format_paragraph',
  'format_shape',
  'format_cells',
  'clear_range',
  'set_formula',
  'insert_rows',
  'delete_rows',
  'insert_columns',
  'delete_columns',
  'freeze_panes',
  'column_width',
  'slide_duplicate',
  'slide_add',
  'slide_background',
  'slide_size',
  'merge_cells',
  'unmerge_cells',
  'merge_table_cells',
  'unmerge_table_cells',
  'format_table_cell',
  'format_table',
  'set_sheet_tab_color',
  'set_table_row_height',
  'set_sheet_visibility',
  'set_sheet_view',
  'set_sheet_page_setup',
  'set_data_validation',
  'set_sheet_protection',
  'slide_hidden',
  'slide_transition',
  'shape_duplicate',
  'shape_add',
  'shape_order',
  'auto_filter',
  'header_footer',
  'slide_notes',
  'row_height',
  'hide_rows',
  'hide_columns',
  'help',
] as const;

/** officecli `help <format> <verb> <element>` 支持的动词 */
const HELP_VERBS = ['add', 'set', 'get', 'query', 'remove'] as const;
type EditOp = (typeof EDIT_OPS)[number];

const MUTATION_OPS: ReadonlySet<EditOp> = new Set<EditOp>([
  'set',
  'add',
  'remove',
  'move',
  'swap',
  'batch',
  'find_replace',
  'fill_template',
  'set_metadata',
  'page_setup',
  'add_sheet',
  'rename_sheet',
  'delete_sheet',
  'slide_delete',
  'slide_reorder',
  'format_paragraph',
  'format_shape',
  'format_cells',
  'clear_range',
  'set_formula',
  'insert_rows',
  'delete_rows',
  'insert_columns',
  'delete_columns',
  'freeze_panes',
  'column_width',
  'slide_duplicate',
  'slide_add',
  'slide_background',
  'slide_size',
  'merge_cells',
  'unmerge_cells',
  'merge_table_cells',
  'unmerge_table_cells',
  'format_table_cell',
  'format_table',
  'set_sheet_tab_color',
  'set_table_row_height',
  'set_sheet_visibility',
  'set_sheet_view',
  'set_sheet_page_setup',
  'set_data_validation',
  'set_sheet_protection',
  'slide_hidden',
  'slide_transition',
  'shape_duplicate',
  'shape_add',
  'shape_order',
  'auto_filter',
  'header_footer',
  'slide_notes',
  'row_height',
  'hide_rows',
  'hide_columns',
]);

/** 无论 officecli 是否可用统一走原生实现的操作（结构/属性/模板/全文替换） */
const NATIVE_ONLY_OPS: ReadonlySet<EditOp> = new Set<EditOp>([
  'find_replace',
  'fill_template',
  'set_metadata',
  'page_setup',
  'add_sheet',
  'rename_sheet',
  'delete_sheet',
  'slide_delete',
  'slide_reorder',
  'format_paragraph',
  'format_shape',
  'format_cells',
  'clear_range',
  'set_formula',
  'insert_rows',
  'delete_rows',
  'insert_columns',
  'delete_columns',
  'freeze_panes',
  'column_width',
  'slide_duplicate',
  'slide_add',
  'slide_background',
  'slide_size',
  'merge_cells',
  'unmerge_cells',
  'merge_table_cells',
  'unmerge_table_cells',
  'format_table_cell',
  'format_table',
  'set_sheet_tab_color',
  'set_table_row_height',
  'set_sheet_visibility',
  'set_sheet_view',
  'set_sheet_page_setup',
  'set_data_validation',
  'set_sheet_protection',
  'slide_hidden',
  'slide_transition',
  'shape_duplicate',
  'shape_add',
  'shape_order',
  'auto_filter',
  'header_footer',
  'slide_notes',
  'row_height',
  'hide_rows',
  'hide_columns',
]);

/** 由 OfficeLayoutAndStructureEdit 处理的结构/版式操作 */
const STRUCTURE_OPS: ReadonlySet<EditOp> = new Set<EditOp>([
  'page_setup',
  'add_sheet',
  'rename_sheet',
  'delete_sheet',
  'slide_delete',
  'slide_reorder',
]);

/** 只读操作：直接读源文件，不复制副本（也不会走 save） */
const READ_ONLY_OPS: ReadonlySet<EditOp> = new Set<EditOp>([
  'get',
  'query',
  'validate',
  'view',
]);

const EDIT_TIMEOUT_MS = 30_000;

export interface OfficeEditRunResult {
  ok: boolean;
  stdout?: string;
  error?: string;
}

export type OfficeEditRunner = (
  args: string[],
  timeoutMs?: number
) => Promise<OfficeEditRunResult>;

export interface OfficeEditToolSessionPort {
  /**
   * 若目标文件存在活动共享草稿会话，则把本次工具调用转到草稿执行；
   * 返回 null 表示无活动会话（调用方保持既有 copy/overwrite 行为）。
   */
  applyFromTool(
    filePath: string,
    input: Record<string, unknown>,
    options?: { sourceToolUseId?: string }
  ): Promise<Awaited<ReturnType<Tool['execute']>> | null>;
}

export interface OfficeEditToolDeps {
  /** 测试注入：替代真实 officecli 执行 */
  runner?: OfficeEditRunner;
  /** 测试注入：检测 officecli 是否可用 */
  isAvailable?: () => Promise<boolean>;
  /** 测试注入：输出目录解析 */
  resolveOutputDir?: () => string;
  /** 共享草稿会话端口（app 注入；缺省无会话感知） */
  sessionToolPort?: OfficeEditToolSessionPort;
}

async function defaultRunner(
  args: string[],
  timeoutMs: number = EDIT_TIMEOUT_MS
): Promise<OfficeEditRunResult> {
  const res = await runOfficeCLI(args, {
    timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (!res.ok) {
    return {
      ok: false,
      stdout: res.stdout,
      error: (res.error ?? 'officecli 调用失败').trim().slice(0, 500),
    };
  }
  return { ok: true, stdout: res.stdout };
}

async function defaultIsAvailable(): Promise<boolean> {
  return isOfficeCLIAvailable();
}

const EDIT_PARAMS: ToolParam[] = [
  {
    name: 'file_path',
    type: 'string',
    description: '既有文档路径（仅支持 .docx / .xlsx / .pptx）',
    required: true,
  },
  {
    name: 'op',
    type: 'string',
    description:
      'officecli 操作（get/query/set/add/remove/move/swap/batch/find_replace/fill_template/set_metadata/format_* /slide_* /insert_rows 等）；完整操作与参数 schema 用 op=help 查询。',
    required: true,
    enum: [...EDIT_OPS],
  },
  {
    name: 'path',
    type: 'string',
    description:
      '节点路径（1-based）：docx 如 /body/p[1]；pptx 如 /slide[1]/shape[2]；xlsx 如 /<工作表名>/A1（工作表名以根节点实际名称为准）',
    required: false,
  },
  {
    name: 'selector',
    type: 'string',
    description: 'query 选择器（如 cell[bold=true]）',
    required: false,
  },
  {
    name: 'parent',
    type: 'string',
    description: 'add 的父节点路径',
    required: false,
  },
  {
    name: 'type',
    type: 'string',
    description:
      'add/help 的元素类型（docx：p/table/comment/footnote/chart 等；pptx：slide/shape/textbox 等；xlsx：sheet/row/column/cell 等），详见 op=help。',
    required: false,
  },
  {
    name: 'verb',
    type: 'string',
    description:
      'help 可选：元素支持的操作（add / set / get / query / remove），如 op=help + type=comment + verb=add',
    required: false,
  },
  {
    name: 'props',
    type: 'object',
    description:
      '操作属性键值（如 { text, bold }；find_replace 用 { find, replace }；fill_template 用 { data, strict? }）；完整键值 schema 见 op=help。',
    required: false,
  },
  {
    name: 'to',
    type: 'string',
    description: 'move 的目标位置（与 after/before 可替代）',
    required: false,
  },
  {
    name: 'after',
    type: 'string',
    description: 'move 的 after 目标节点',
    required: false,
  },
  {
    name: 'before',
    type: 'string',
    description: 'move 的 before 目标节点',
    required: false,
  },
  {
    name: 'path2',
    type: 'string',
    description: 'swap 的第二个节点路径',
    required: false,
  },
  {
    name: 'commands',
    type: 'array',
    description:
      'batch 命令数组，每项为对象（如 [{"command":"set","path":"/body/p[1]","props":{"text":"Hi"}}]）',
    required: false,
  },
  {
    name: 'mode',
    type: 'string',
    description:
      'view 模式（text / annotated / outline / stats / issues，默认 outline）',
    required: false,
  },
  {
    name: 'compact',
    type: 'boolean',
    description: 'query 是否返回 compact 行格式',
    required: false,
  },
  {
    name: 'save_mode',
    type: 'string',
    description:
      '保存模式：copy（默认，另存副本，原文件不改）| overwrite（覆盖源文件；仅允许输出目录/会话工作区内文件，需审批并先写多级历史备份）',
    required: false,
    enum: ['copy', 'overwrite'],
    default: 'copy',
  },
  {
    name: 'output_path',
    type: 'string',
    description:
      '另存路径（仅变更类操作；只读操作忽略此参数，不产生副本）；默认写入全局输出目录 <name>-edited.<ext>；禁止覆盖原文件（save_mode=copy）',
    required: false,
  },
  {
    name: 'overwrite',
    type: 'boolean',
    description: '另存目标已存在时是否允许覆盖（默认 false，不影响原文件）',
    required: false,
  },
  {
    name: 'visual_check',
    type: 'boolean',
    description:
      '变更类操作保存后是否自动渲染第 1 页并附图到工具结果（默认 false；只读操作忽略；需要本机 LibreOffice Kit/soffice/Word COM，缺少引擎时如实说明不伪造图）',
    required: false,
    default: false,
  },
  {
    name: 'expected_revision',
    type: 'number',
    description:
      '共享草稿会话的可选乐观并发版本号（仅存在活动编辑会话时生效）；不匹配会失败并返回当前版本，不覆盖草稿',
    required: false,
  },
];

function failure(
  error: string,
  failureKind: ToolFailureKind,
  startedAt: number
): Awaited<ReturnType<Tool['execute']>> {
  return {
    status: ToolExecutionStatus.FAILURE,
    data: { success: false, failureKind, error },
    output: '',
    errorOutput: error,
    executionTime: Date.now() - startedAt,
    executionId: `office_edit_${Date.now()}`,
    toolName: 'office:edit',
    timestamp: Date.now(),
  };
}

function approvalRequired(
  reason: string,
  startedAt: number
): Awaited<ReturnType<Tool['execute']>> {
  return {
    status: ToolExecutionStatus.REQUIRES_APPROVAL,
    requireApproval: true,
    approvalReason: reason,
    data: {
      success: false,
      failureKind: 'permission_denied',
      error: reason,
    },
    output: `⚠ 覆盖原文件需要审批确认：${reason}`,
    errorOutput: '',
    executionTime: Date.now() - startedAt,
    executionId: `office_edit_${Date.now()}`,
    toolName: 'office:edit',
    timestamp: Date.now(),
  };
}

/** 覆盖模式是否已获批（审批放行缓存命中，或 bypass 档已自动放行） */
function isOverwriteApproved(
  input: Record<string, unknown>,
  context?: ToolUseContext
): boolean {
  if (context?.policyContext?.autoApproved === true) return true;
  const sessionId = context?.sessionId;
  if (!sessionId) return false;
  return isToolCallApproved(
    sessionId,
    'office:edit',
    input,
    undefined,
    getActiveTaskId(sessionId)
  );
}

/** 从入参提取用于定位引用的节点路径（path / parent / batch 首条命令） */
function extractLocatorPath(input: Record<string, unknown>): string {
  if (typeof input['path'] === 'string' && input['path']) return input['path'];
  if (typeof input['parent'] === 'string' && input['parent'])
    return input['parent'];
  if (Array.isArray(input['commands'])) {
    for (const cmd of input['commands']) {
      if (cmd && typeof cmd === 'object') {
        const record = cmd as Record<string, unknown>;
        const candidate = record['path'] ?? record['parent'];
        if (typeof candidate === 'string' && candidate) return candidate;
      }
    }
  }
  return '';
}

/** 构造可在聊天中点击的定位引用（复用 20261224 定位 chip 解析） */
function buildOfficeLocator(
  filePath: string,
  input: Record<string, unknown>
): string | undefined {
  const spec = extractLocatorPath(input);
  if (!spec) return undefined;
  const name = basename(filePath);
  const ext = extname(filePath).slice(1).toLowerCase();
  if (ext === 'docx') {
    const match = /\/body\/p\[(\d+)\]/.exec(spec);
    return match ? `[[office:${name}#docx:paragraph=${match[1]}]]` : undefined;
  }
  if (ext === 'pptx') {
    const match = /\/slide\[(\d+)\]/.exec(spec);
    return match ? `[[office:${name}#pptx:${match[1]}]]` : undefined;
  }
  if (ext === 'xlsx') {
    const match = /^\/([^/]+)\/([A-Za-z]{1,3}[1-9]\d*)$/.exec(spec);
    return match
      ? `[[office:${name}#xlsx:${match[1]}!${match[2].toUpperCase()}]]`
      : undefined;
  }
  return undefined;
}

/** 原生回退：用 documentReadService 抽取文本（供差异摘要；失败退化为 coarse） */
async function readNativeDocumentText(
  filePath: string
): Promise<string | null> {
  try {
    const extracted = await extractDocument(filePath);
    return extracted.markdown ?? extracted.text ?? null;
  } catch {
    // @ignore-catch — 原生文本抽取失败时差异摘要退化为 coarse（不阻断编辑）
    return null;
  }
}

function propsToArgs(props: unknown): string[] | null {
  if (props === undefined || props === null) return [];
  if (typeof props !== 'object' || Array.isArray(props)) return null;
  const out: string[] = [];
  for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') return null;
    out.push('--prop', `${key}=${String(value)}`);
  }
  return out;
}

function buildHelpArgs(
  format: string,
  input: Record<string, unknown>
): string[] | { error: string } {
  const verb = typeof input['verb'] === 'string' ? input['verb'].trim() : '';
  if (verb && !(HELP_VERBS as readonly string[]).includes(verb)) {
    return { error: `help 的 verb 仅支持 ${HELP_VERBS.join(' / ')}` };
  }
  const element = typeof input['type'] === 'string' ? input['type'].trim() : '';
  return [
    'help',
    format,
    ...(verb ? [verb] : []),
    ...(element ? [element] : []),
    '--json',
  ];
}

function buildCommandArgs(
  op: EditOp,
  dest: string,
  input: Record<string, unknown>
): string[] | { error: string } {
  const path = typeof input['path'] === 'string' ? input['path'] : '';
  if (op === 'help') {
    return buildHelpArgs(extname(dest).slice(1).toLowerCase(), input);
  }
  const propsArgs = propsToArgs(input['props']);
  if (propsArgs === null) {
    return { error: 'props 必须是扁平键值对象（值仅支持字符串/数字/布尔）' };
  }
  if (op === 'get') {
    return ['get', dest, path || '/', '--json'];
  }
  if (op === 'query') {
    const selector =
      typeof input['selector'] === 'string' ? input['selector'] : '';
    if (!selector) return { error: 'query 需要 selector' };
    return [
      'query',
      dest,
      selector,
      ...(input['compact'] === true ? ['--compact'] : []),
      '--json',
    ];
  }
  if (op === 'validate') {
    return ['validate', dest, '--json'];
  }
  if (op === 'view') {
    const mode = typeof input['mode'] === 'string' ? input['mode'] : 'outline';
    return ['view', dest, mode];
  }
  if (op === 'set') {
    if (!path) return { error: 'set 需要 path' };
    if (propsArgs.length === 0) return { error: 'set 需要 props' };
    return ['set', dest, path, ...propsArgs, '--json'];
  }
  if (op === 'add') {
    const parent = typeof input['parent'] === 'string' ? input['parent'] : '';
    const type = typeof input['type'] === 'string' ? input['type'] : '';
    if (!parent) return { error: 'add 需要 parent' };
    if (!type) return { error: 'add 需要 type' };
    return ['add', dest, parent, '--type', type, ...propsArgs, '--json'];
  }
  if (op === 'remove') {
    if (!path) return { error: 'remove 需要 path' };
    return ['remove', dest, path, '--json'];
  }
  if (op === 'move') {
    if (!path) return { error: 'move 需要 path' };
    const to = input['to'];
    const after = input['after'];
    const before = input['before'];
    if (
      typeof to !== 'string' &&
      typeof after !== 'string' &&
      typeof before !== 'string'
    ) {
      return { error: 'move 需要 to / after / before 之一' };
    }
    return [
      'move',
      dest,
      path,
      ...(typeof to === 'string' ? ['--to', to] : []),
      ...(typeof after === 'string' ? ['--after', after] : []),
      ...(typeof before === 'string' ? ['--before', before] : []),
      '--json',
    ];
  }
  if (op === 'swap') {
    const path2 = typeof input['path2'] === 'string' ? input['path2'] : '';
    if (!path || !path2) return { error: 'swap 需要 path 与 path2' };
    return ['swap', dest, path, path2, '--json'];
  }
  // batch
  const commands = input['commands'];
  if (!Array.isArray(commands) || commands.length === 0) {
    return { error: 'batch 需要非空 commands 数组' };
  }
  return ['batch', dest, '--commands', JSON.stringify(commands), '--json'];
}

/**
 * 创建 `office:edit` 工具（DocModule 运行期注册）。
 */
export function createOfficeEditTool(deps: OfficeEditToolDeps = {}): Tool {
  const runner = deps.runner ?? defaultRunner;
  const isAvailable = deps.isAvailable ?? defaultIsAvailable;
  const getOutputDir = deps.resolveOutputDir ?? resolveOutputDir;

  return {
    name: 'office:edit',
    description:
      '局部编辑既有 Office 文档（docx/xlsx/pptx）：支持读取/查询、文本与格式修改、批注/脚注/图表/幻灯片等（完整操作与参数用 op=help 查 schema）。' +
      '存在活动共享编辑草稿会话时自动编辑草稿并返回 editSessionId/revision（原文件未修改，待发布）；无会话时变更默认 save_mode=copy（原文件不修改），overwrite 需审批；缺 officecli 时常用文本/结构操作走原生 OOXML 回退；不重建 Markdown 冒充编辑。',
    params: EDIT_PARAMS,
    aliases: ['office_edit', 'doc_edit'],
    searchTips: [
      'office',
      'edit',
      'docx',
      'xlsx',
      'pptx',
      'set',
      'batch',
      'help',
      'comment',
      'footnote',
      'chart',
      'notes',
      'officecli',
    ],
    isEnabled: () => true,
    isReadOnly: () => false,
    isDestructive: () => false,
    isConcurrencySafe: () => false,

    async execute(input: Record<string, unknown>, context?: ToolUseContext) {
      const startedAt = Date.now();
      const rawPath =
        typeof input['file_path'] === 'string' ? input['file_path'].trim() : '';
      if (!rawPath) {
        return failure(
          'file_path 必填：既有 Office 文档路径',
          'tool_error',
          startedAt
        );
      }
      const source = resolve(rawPath);
      if (!existsSync(source) || !statSync(source).isFile()) {
        return failure(`文件不存在：${source}`, 'not_found', startedAt);
      }
      const ext = extname(source).toLowerCase();
      if (!EDIT_FORMATS.has(ext)) {
        return failure(
          `仅支持编辑 docx/xlsx/pptx，收到：${ext || '(无扩展名)'}`,
          'tool_error',
          startedAt
        );
      }
      const op = input['op'];
      if (typeof op !== 'string' || !EDIT_OPS.includes(op as EditOp)) {
        return failure(
          `op 非法：${String(op)}；支持 ${EDIT_OPS.join(' / ')}`,
          'tool_error',
          startedAt
        );
      }
      const editOp = op as EditOp;

      // Phase 1A：存在活动共享草稿会话时，由 host 会话端口接管目标文件；
      // 无会话/只读 help 等返回 null 时继续原 copy/overwrite 流程（兼容旧行为）。
      if (deps.sessionToolPort) {
        try {
          const delegated = await deps.sessionToolPort.applyFromTool(
            source,
            input,
            {
              ...(context?.toolUseId
                ? { sourceToolUseId: context.toolUseId }
                : {}),
            }
          );
          if (delegated) return delegated;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const failureResult = failure(message, 'tool_error', startedAt);
          const code =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          const currentRevision =
            err && typeof err === 'object' && 'currentRevision' in err
              ? (err as { currentRevision?: unknown }).currentRevision
              : undefined;
          return {
            ...failureResult,
            data: {
              ...(failureResult.data as Record<string, unknown>),
              ...(typeof code === 'string' ? { sessionErrorCode: code } : {}),
              ...(typeof currentRevision === 'number'
                ? { currentRevision }
                : {}),
            },
          };
        }
      }

      const officeCliAvailable = await isAvailable();

      if (editOp === 'help') {
        if (!officeCliAvailable) {
          return failure(
            '未安装或无法运行 officecli：无法查询 help schema（请先安装 officecli）',
            'env_unavailable',
            startedAt
          );
        }
        const helpArgs = buildHelpArgs(ext.slice(1), input);
        if (!Array.isArray(helpArgs)) {
          return failure(helpArgs.error, 'tool_error', startedAt);
        }
        const helpResult = await runner(helpArgs);
        if (!helpResult.ok) {
          return failure(
            `officecli help 失败：${helpResult.error ?? '未知错误'}`,
            'tool_error',
            startedAt
          );
        }
        const helpOutput = helpResult.stdout ?? '';
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: {
            success: true,
            sourcePath: source,
            format: ext.slice(1),
            op: 'help',
            result: helpOutput,
          },
          output: helpOutput,
          errorOutput: '',
          executionTime: Date.now() - startedAt,
          executionId: `office_edit_${Date.now()}`,
          toolName: 'office:edit',
          timestamp: Date.now(),
        };
      }

      // 只读操作直接作用于源文件：不复制、不 save，因此不会在输出目录留下 -edited 副本
      const readOnly = READ_ONLY_OPS.has(editOp);
      const outputDir = getOutputDir();

      // 阶段 4（2026-12-25）：officecli 不可用时，docx/xlsx/pptx 基础文本编辑与 batch / find_replace 走原生 OOXML 回退；
      // 只读/其他 op/格式仍如实 env_unavailable（不伪造成功）。
      const isDocxTableNativeEdit =
        ext === '.docx' &&
        ((editOp === 'add' &&
          (input['type'] === 'row' ||
            input['type'] === 'table' ||
            input['type'] === 'column' ||
            input['type'] === 'page_break' ||
            (typeof input['parent'] === 'string' &&
              input['parent'].includes('/tbl[')))) ||
          (editOp === 'remove' &&
            typeof input['path'] === 'string' &&
            input['path'].includes('/tbl[')));
      const nativeOnlyOp = NATIVE_ONLY_OPS.has(editOp);
      let nativeMode = false;
      if (!readOnly && (!officeCliAvailable || nativeOnlyOp)) {
        if (editOp === 'fill_template') {
          const rawProps = input['props'];
          const props =
            rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps)
              ? (rawProps as Record<string, unknown>)
              : null;
          const data = props?.['data'];
          if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return failure(
              'fill_template 需要 props.data 对象（占位符名 → 值）',
              'tool_error',
              startedAt
            );
          }
          nativeMode = true;
        } else if (nativeOnlyOp && editOp !== 'find_replace') {
          nativeMode = true;
        } else if (isDocxTableNativeEdit) {
          nativeMode = true;
        } else {
          const support = checkNativeOfficeEditSupported(
            ext.slice(1),
            editOp,
            input
          );
          if (!support.supported) {
            return failure(
              `未安装或无法运行 officecli：${support.reason}（可先安装 officecli，或改用 file_convert 先转换格式）`,
              'env_unavailable',
              startedAt
            );
          }
          nativeMode = true;
        }
      }
      if (readOnly && !officeCliAvailable) {
        return failure(
          '未安装或无法运行 officecli：无法执行只读读取/校验（原生回退仅覆盖编辑类操作）',
          'env_unavailable',
          startedAt
        );
      }

      if (readOnly) {
        try {
          const built = buildCommandArgs(editOp, source, input);
          if (!Array.isArray(built)) {
            return failure(built.error, 'tool_error', startedAt);
          }
          const runResult = await runner(built);
          if (!runResult.ok) {
            return failure(
              `officecli ${editOp} 失败：${runResult.error ?? '未知错误'}`,
              'tool_error',
              startedAt
            );
          }
          // 释放 officecli resident（Windows 下保持句柄会阻止临时目录清理）；best-effort
          await runner(['close', source, '--json']);
          const output = [
            `已读取源文件（${editOp}，只读、未生成副本）：${source}`,
            ...(runResult.stdout ? [runResult.stdout] : []),
          ].join('\n');
          return {
            status: ToolExecutionStatus.SUCCESS,
            data: {
              success: true,
              sourcePath: source,
              filePath: source,
              file: source,
              op: editOp,
              result: runResult.stdout ?? '',
            },
            output,
            errorOutput: '',
            executionTime: Date.now() - startedAt,
            executionId: `office_edit_${Date.now()}`,
            toolName: 'office:edit',
            timestamp: Date.now(),
          };
        } catch (err) {
          // @ignore-catch — 已通过 failure() 结构化返回失败结果（工具失败归因），非静默吞掉
          return failure(
            err instanceof Error ? err.message : String(err),
            'tool_error',
            startedAt
          );
        }
      }

      // 保存模式：copy（默认，另存副本）| overwrite（覆盖源文件，需审批 + 历史备份）
      let saveMode: 'copy' | 'overwrite' = 'copy';
      const saveModeRaw = input['save_mode'];
      if (
        saveModeRaw !== undefined &&
        saveModeRaw !== null &&
        saveModeRaw !== ''
      ) {
        if (saveModeRaw === 'copy' || saveModeRaw === 'overwrite') {
          saveMode = saveModeRaw;
        } else {
          return failure(
            `save_mode 非法：${String(saveModeRaw)}；仅支持 copy / overwrite`,
            'tool_error',
            startedAt
          );
        }
      }

      let dest = source;
      if (saveMode === 'overwrite') {
        if (
          typeof input['output_path'] === 'string' &&
          input['output_path'].trim() &&
          resolve(input['output_path'].trim()) !== source
        ) {
          return failure(
            'save_mode=overwrite 时不能同时指定不同的 output_path',
            'tool_error',
            startedAt
          );
        }
        const allowedRoots = [outputDir, context?.options?.cwd].filter(
          (root): root is string =>
            typeof root === 'string' && root.trim() !== ''
        );
        if (
          allowedRoots.length === 0 ||
          !allowedRoots.some((root) => isPathWithin(root, source))
        ) {
          return failure(
            'save_mode=overwrite 仅允许覆盖全局输出目录或会话工作区内的文件',
            'permission_denied',
            startedAt
          );
        }
        if (!isOverwriteApproved(input, context)) {
          return approvalRequired(
            `将覆盖原文件（save_mode=overwrite）：${source}；` +
              '批准后先写入 .office-history 多级历史备份，再原子写回',
            startedAt
          );
        }
        dest = source;
      } else {
        if (
          typeof input['output_path'] === 'string' &&
          input['output_path'].trim()
        ) {
          dest = resolve(input['output_path'].trim());
        } else {
          const base = basename(source, extname(source));
          dest = join(outputDir, `${base}-edited${ext}`);
        }
        if (dest === source) {
          return failure(
            'output_path 不能与 file_path 相同：编辑必须另存新文件，禁止覆盖原文件',
            'tool_error',
            startedAt
          );
        }
        if (
          !isPathWithin(outputDir, dest) &&
          !isPathWithin(dirname(source), dest)
        ) {
          return failure(
            'output_path 仅允许落在全局输出目录或源文件所在目录',
            'permission_denied',
            startedAt
          );
        }
        if (existsSync(dest) && input['overwrite'] !== true) {
          return failure(
            `目标文件已存在：${dest}（传 overwrite=true 允许覆盖该副本；原文件不受影响）`,
            'tool_error',
            startedAt
          );
        }
      }

      // 参数预检：缺失 path/props 等错误在写入备份前返回（原生回退已在上面完成支持性校验）
      if (!nativeMode) {
        const precheck = buildCommandArgs(editOp, dest, input);
        if (!Array.isArray(precheck)) {
          return failure(precheck.error, 'tool_error', startedAt);
        }
      }

      const baseline = captureFileFingerprint(source);
      let beforeText: string | null = null;
      if (nativeMode) {
        beforeText = await readNativeDocumentText(source);
      } else {
        try {
          const beforeView = await runner(['view', source, 'text']);
          beforeText = beforeView.ok ? (beforeView.stdout ?? null) : null;
          // 释放可能产生的 resident 句柄（Windows 下会阻塞后续重命名/覆盖）
          await runner(['close', source, '--json']);
        } catch {
          // @ignore-catch — 基线文本视图缺失时差异摘要退化为 coarse
          beforeText = null;
        }
      }

      const guardian = new ExecutionGuardian();
      const historyRoot = resolveOfficeHistoryRoot(outputDir);
      const sessionId = context?.sessionId || 'default';
      const locatorPath = extractLocatorPath(input);
      const label = `${editOp}${locatorPath ? ` ${locatorPath}` : ''}`;

      let runStdout = '';
      let changeSummary: OfficeChangeSummary | undefined;
      try {
        mkdirSync(dirname(dest), { recursive: true });
        const writeResult = await guardian.guardedWrite(
          'edit',
          dest,
          async (tmpPath) => {
            if (nativeMode) {
              const rawProps = input['props'];
              const nativeProps =
                rawProps &&
                typeof rawProps === 'object' &&
                !Array.isArray(rawProps)
                  ? (rawProps as Record<string, unknown>)
                  : {};
              let native:
                | { ok: true; buffer: Buffer; summary: string }
                | { ok: false; reason: string };
              if (editOp === 'fill_template') {
                const filled = fillOfficeTemplate({
                  buffer: readFileSync(source),
                  format: ext.slice(1),
                  data: nativeProps['data'] as Record<string, unknown>,
                  strict: nativeProps['strict'] !== false,
                });
                native = filled.ok
                  ? {
                      ok: true,
                      buffer: filled.buffer,
                      summary: filled.summary,
                    }
                  : { ok: false, reason: filled.reason };
              } else if (editOp === 'set_metadata') {
                native = setOfficeDocumentMetadata(
                  readFileSync(source),
                  ext.slice(1),
                  nativeProps
                );
              } else if (STRUCTURE_OPS.has(editOp)) {
                native = applyOfficeStructureEdit(
                  ext.slice(1),
                  editOp,
                  readFileSync(source),
                  nativeProps
                );
              } else if (isDocxTableNativeEdit) {
                const tableSource = readFileSync(source);
                const parent =
                  typeof input['parent'] === 'string' ? input['parent'] : '';
                const type =
                  typeof input['type'] === 'string' ? input['type'] : '';
                if (editOp === 'add' && type === 'table') {
                  native = insertDocxTable(
                    tableSource,
                    parent,
                    type,
                    nativeProps
                  );
                } else if (editOp === 'add' && type === 'column') {
                  native = addDocxTableColumn(
                    tableSource,
                    parent,
                    type,
                    nativeProps
                  );
                } else if (editOp === 'add' && type === 'page_break') {
                  native = insertDocxPageBreak(tableSource, parent, type);
                } else if (editOp === 'add') {
                  native = addDocxTableRow(
                    tableSource,
                    parent,
                    type,
                    nativeProps
                  );
                } else {
                  const targetPath =
                    typeof input['path'] === 'string' ? input['path'] : '';
                  native = /\/col\[\d+\]$/.test(targetPath)
                    ? removeDocxTableColumn(tableSource, targetPath)
                    : removeDocxTableRow(tableSource, targetPath);
                }
              } else if (editOp === 'merge_cells') {
                native =
                  ext === '.xlsx'
                    ? mergeXlsxCells(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'merge_cells 仅支持 xlsx 格式' };
              } else if (editOp === 'unmerge_cells') {
                native =
                  ext === '.xlsx'
                    ? unmergeXlsxCells(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'unmerge_cells 仅支持 xlsx 格式' };
              } else if (editOp === 'merge_table_cells') {
                native =
                  ext === '.docx'
                    ? mergeDocxTableCells(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath,
                        nativeProps
                      )
                    : {
                        ok: false,
                        reason: 'merge_table_cells 仅支持 docx 格式',
                      };
              } else if (editOp === 'unmerge_table_cells') {
                native =
                  ext === '.docx'
                    ? unmergeDocxTableCells(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath
                      )
                    : {
                        ok: false,
                        reason: 'unmerge_table_cells 仅支持 docx 格式',
                      };
              } else if (editOp === 'format_table_cell') {
                native =
                  ext === '.docx'
                    ? formatDocxTableCell(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath,
                        nativeProps
                      )
                    : {
                        ok: false,
                        reason: 'format_table_cell 仅支持 docx 格式',
                      };
              } else if (editOp === 'format_table') {
                native =
                  ext === '.docx'
                    ? formatDocxTable(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath,
                        nativeProps
                      )
                    : {
                        ok: false,
                        reason: 'format_table 仅支持 docx 格式',
                      };
              } else if (editOp === 'set_sheet_tab_color') {
                native =
                  ext === '.xlsx'
                    ? setXlsxSheetTabColor(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_sheet_tab_color 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'set_table_row_height') {
                native =
                  ext === '.docx'
                    ? setDocxTableRowHeight(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath,
                        nativeProps
                      )
                    : {
                        ok: false,
                        reason: 'set_table_row_height 仅支持 docx 格式',
                      };
              } else if (editOp === 'set_sheet_visibility') {
                native =
                  ext === '.xlsx'
                    ? setXlsxSheetVisibility(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_sheet_visibility 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'set_sheet_view') {
                native =
                  ext === '.xlsx'
                    ? setXlsxSheetView(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_sheet_view 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'set_sheet_page_setup') {
                native =
                  ext === '.xlsx'
                    ? setXlsxSheetPageSetup(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_sheet_page_setup 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'set_data_validation') {
                native =
                  ext === '.xlsx'
                    ? setXlsxDataValidation(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_data_validation 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'set_sheet_protection') {
                native =
                  ext === '.xlsx'
                    ? setXlsxSheetProtection(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'set_sheet_protection 仅支持 xlsx 格式',
                      };
              } else if (editOp === 'slide_hidden') {
                native =
                  ext === '.pptx'
                    ? setPptxSlideHidden(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'slide_hidden 仅支持 pptx 格式',
                      };
              } else if (editOp === 'slide_transition') {
                native =
                  ext === '.pptx'
                    ? setPptxSlideTransition(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'slide_transition 仅支持 pptx 格式',
                      };
              } else if (editOp === 'shape_duplicate') {
                native =
                  ext === '.pptx'
                    ? duplicatePptxShape(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'shape_duplicate 仅支持 pptx 格式',
                      };
              } else if (editOp === 'shape_add') {
                native =
                  ext === '.pptx'
                    ? addPptxShape(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'shape_add 仅支持 pptx 格式' };
              } else if (editOp === 'shape_order') {
                native =
                  ext === '.pptx'
                    ? reorderPptxShape(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'shape_order 仅支持 pptx 格式' };
              } else if (editOp === 'auto_filter') {
                native =
                  ext === '.xlsx'
                    ? setXlsxAutoFilter(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'auto_filter 仅支持 xlsx 格式' };
              } else if (editOp === 'slide_add') {
                native =
                  ext === '.pptx'
                    ? addPptxSlide(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'slide_add 仅支持 pptx 格式' };
              } else if (editOp === 'slide_background') {
                native =
                  ext === '.pptx'
                    ? setPptxSlideBackground(readFileSync(source), nativeProps)
                    : {
                        ok: false,
                        reason: 'slide_background 仅支持 pptx 格式',
                      };
              } else if (editOp === 'slide_size') {
                native =
                  ext === '.pptx'
                    ? setPptxSlideSize(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'slide_size 仅支持 pptx 格式' };
              } else if (editOp === 'header_footer') {
                native =
                  ext === '.docx'
                    ? setDocxHeaderFooter(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'header_footer 仅支持 docx 格式' };
              } else if (editOp === 'slide_notes') {
                native =
                  ext === '.pptx'
                    ? setPptxSlideNotes(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'slide_notes 仅支持 pptx 格式' };
              } else if (editOp === 'row_height') {
                native =
                  ext === '.xlsx'
                    ? setXlsxRowHeight(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'row_height 仅支持 xlsx 格式' };
              } else if (editOp === 'hide_rows') {
                native =
                  ext === '.xlsx'
                    ? setXlsxHideRows(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'hide_rows 仅支持 xlsx 格式' };
              } else if (editOp === 'hide_columns') {
                native =
                  ext === '.xlsx'
                    ? setXlsxHideColumns(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'hide_columns 仅支持 xlsx 格式' };
              } else if (editOp === 'format_paragraph') {
                native =
                  ext === '.docx'
                    ? formatDocxParagraph(
                        readFileSync(source),
                        nativeProps,
                        typeof input['path'] === 'string'
                          ? input['path']
                          : undefined
                      )
                    : {
                        ok: false,
                        reason: 'format_paragraph 仅支持 docx 格式',
                      };
              } else if (editOp === 'format_shape') {
                native =
                  ext === '.pptx'
                    ? formatPptxShape(
                        readFileSync(source),
                        nativeProps,
                        typeof input['path'] === 'string'
                          ? input['path']
                          : undefined
                      )
                    : { ok: false, reason: 'format_shape 仅支持 pptx 格式' };
              } else if (editOp === 'format_cells') {
                native =
                  ext === '.xlsx'
                    ? formatXlsxCells(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'format_cells 仅支持 xlsx 格式' };
              } else if (editOp === 'clear_range') {
                native =
                  ext === '.xlsx'
                    ? clearXlsxRange(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'clear_range 仅支持 xlsx 格式' };
              } else if (editOp === 'set_formula') {
                native =
                  ext === '.xlsx'
                    ? setXlsxCellFormula(
                        readFileSync(source),
                        typeof input['path'] === 'string'
                          ? input['path']
                          : locatorPath,
                        nativeProps
                      )
                    : { ok: false, reason: 'set_formula 仅支持 xlsx 格式' };
              } else if (editOp === 'insert_rows') {
                native =
                  ext === '.xlsx'
                    ? insertXlsxRows(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'insert_rows 仅支持 xlsx 格式' };
              } else if (editOp === 'delete_rows') {
                native =
                  ext === '.xlsx'
                    ? deleteXlsxRows(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'delete_rows 仅支持 xlsx 格式' };
              } else if (editOp === 'insert_columns') {
                native =
                  ext === '.xlsx'
                    ? insertXlsxColumns(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'insert_columns 仅支持 xlsx 格式' };
              } else if (editOp === 'delete_columns') {
                native =
                  ext === '.xlsx'
                    ? deleteXlsxColumns(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'delete_columns 仅支持 xlsx 格式' };
              } else if (editOp === 'freeze_panes') {
                native =
                  ext === '.xlsx'
                    ? setXlsxFreezePanes(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'freeze_panes 仅支持 xlsx 格式' };
              } else if (editOp === 'column_width') {
                native =
                  ext === '.xlsx'
                    ? setXlsxColumnWidth(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'column_width 仅支持 xlsx 格式' };
              } else if (editOp === 'slide_duplicate') {
                native =
                  ext === '.pptx'
                    ? duplicatePptxSlide(readFileSync(source), nativeProps)
                    : { ok: false, reason: 'slide_duplicate 仅支持 pptx 格式' };
              } else {
                native = applyNativeOfficeEdit({
                  buffer: readFileSync(source),
                  format: ext.slice(1),
                  op: editOp,
                  path:
                    typeof input['path'] === 'string'
                      ? input['path']
                      : locatorPath,
                  parent:
                    typeof input['parent'] === 'string'
                      ? input['parent']
                      : undefined,
                  type:
                    typeof input['type'] === 'string'
                      ? input['type']
                      : undefined,
                  props: nativeProps,
                  commands: input['commands'],
                });
              }
              if (!native.ok) throw new Error(native.reason);
              writeFileSync(tmpPath, native.buffer);
              runStdout = native.summary;
              const validated = validateOoxmlBuffer(native.buffer, {
                format: ext.slice(1) as 'docx' | 'xlsx' | 'pptx',
              });
              if (!validated.valid) {
                const codes = validated.issues.map((i) => i.code).join(', ');
                throw new Error(
                  `编辑后 OOXML 结构校验失败：${codes || 'unknown'}`
                );
              }
              assertFileUnchanged(source, baseline);
              const afterText = await readNativeDocumentText(tmpPath);
              const afterBuf = readFileSync(tmpPath);
              changeSummary = buildOfficeChangeSummary({
                beforeText,
                afterText,
                beforeSha256: baseline.sha256,
                afterSha256: sha256OfBuffer(afterBuf),
                beforeBytes: baseline.size,
                afterBytes: afterBuf.length,
              });
              return;
            }
            copyFileSync(source, tmpPath);

            const built = buildCommandArgs(editOp, tmpPath, input);
            if (!Array.isArray(built)) {
              throw new Error(built.error);
            }
            const runResult = await runner(built);
            if (!runResult.ok) {
              throw new Error(
                `officecli ${editOp} 失败：${runResult.error ?? '未知错误'}`
              );
            }
            runStdout = runResult.stdout ?? '';

            if (MUTATION_OPS.has(editOp)) {
              const saved = await runner(['save', tmpPath, '--json']);
              if (!saved.ok) {
                throw new Error(`保存编辑失败：${saved.error ?? '未知错误'}`);
              }
              const validated = validateOoxmlBuffer(readFileSync(tmpPath), {
                format: ext.slice(1) as 'docx' | 'xlsx' | 'pptx',
              });
              if (!validated.valid) {
                const codes = validated.issues.map((i) => i.code).join(', ');
                throw new Error(
                  `编辑后 OOXML 结构校验失败：${codes || 'unknown'}`
                );
              }
            }
            let afterText: string | null = null;
            try {
              const afterView = await runner(['view', tmpPath, 'text']);
              afterText = afterView.ok ? (afterView.stdout ?? null) : null;
            } catch {
              // @ignore-catch — 编辑后视图缺失时差异摘要退化为 coarse
              afterText = null;
            }
            // 释放 officecli resident（必须在最后一次 view 之后；Windows 下保持句柄会阻止重命名）
            await runner(['close', tmpPath, '--json']);

            // 保存前复检：编辑期间源文件被其他程序/轮次修改 ⇒ 失败 file_changed
            assertFileUnchanged(source, baseline);

            const afterBuf = readFileSync(tmpPath);
            changeSummary = buildOfficeChangeSummary({
              beforeText,
              afterText,
              beforeSha256: baseline.sha256,
              afterSha256: sha256OfBuffer(afterBuf),
              beforeBytes: baseline.size,
              afterBytes: afterBuf.length,
            });
          },
          {
            history: {
              root: historyRoot,
              sessionId,
              label,
              ...(context?.toolUseId ? { toolUseId: context.toolUseId } : {}),
              metadata: () => ({
                ...(changeSummary ? { changeSummary } : {}),
                sourcePath: source,
                saveMode,
              }),
            },
          }
        );

        const reference = buildOfficeLocator(dest, input);
        const headline =
          saveMode === 'overwrite'
            ? `已覆盖原文件执行 ${editOp}：${dest}（编辑前版本已写入历史备份）`
            : `已对副本执行 ${editOp}：${dest}`;
        const output = [
          headline,
          ...(nativeMode
            ? ['执行方式：原生 OOXML 回退（officecli 不可用）']
            : []),
          ...(saveMode === 'overwrite' ? [] : [`原文件未修改：${source}`]),
          ...(changeSummary ? [formatOfficeChangeSummary(changeSummary)] : []),
          ...(reference ? [`引用：${reference}`] : []),
          ...(runStdout ? [runStdout] : []),
        ].join('\n');
        let formattedOutput = `${output}${buildDocumentVisualCheckHint(dest)}`;
        let visualImages: Awaited<
          ReturnType<typeof renderGeneratedDocumentVisualCheck>
        >['images'] = [];
        if (input['visual_check'] === true) {
          const check = await renderGeneratedDocumentVisualCheck(dest, {
            sessionId: context?.sessionId,
          });
          formattedOutput = `${output}${check.note}`;
          visualImages = check.images;
        }
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: {
            success: true,
            sourcePath: source,
            filePath: dest,
            file: dest,
            op: editOp,
            saveMode,
            overwritten: saveMode === 'overwrite',
            ...(nativeMode ? { fallback: 'native-ooxml' } : {}),
            result: runStdout,
            ...(changeSummary ? { changeSummary } : {}),
            ...(writeResult.historyEntryId
              ? { diffRef: writeResult.historyEntryId }
              : {}),
            ...(reference ? { reference } : {}),
          },
          output: formattedOutput,
          ...(visualImages.length > 0 ? { images: visualImages } : {}),
          errorOutput: '',
          executionTime: Date.now() - startedAt,
          executionId: `office_edit_${Date.now()}`,
          toolName: 'office:edit',
          timestamp: Date.now(),
        };
      } catch (err) {
        // @ignore-catch — 已通过 failure() 结构化返回失败结果（工具失败归因），非静默吞掉
        if (err instanceof OfficeFileChangedError) {
          return failure(err.message, 'file_changed', startedAt);
        }
        return failure(
          err instanceof Error ? err.message : String(err),
          'tool_error',
          startedAt
        );
      }
    },

    getInfo() {
      return {
        name: 'office:edit',
        description: this.description,
        params: this.params,
        aliases: this.aliases,
        searchTips: this.searchTips,
        enabled: true,
        readOnly: false,
        destructive: false,
        concurrencySafe: false,
        deferred: false,
        alwaysLoad: false,
        interruptBehavior: 'block' as const,
      };
    },
  };
}

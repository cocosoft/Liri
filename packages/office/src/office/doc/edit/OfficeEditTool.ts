/**
 * `office:edit` 工具（T1-3，2026-12-19）
 *
 * 方案 C：复用本机 officecli 的局部编辑能力（get/query/set/add/remove/move/swap/
 * view/validate/batch），**不**用 Markdown 重建假装编辑。
 *
 * 契约：
 * - 定位方式：docx `/body/p[1]`、pptx `/slide[1]/shape[2]`、xlsx `/Sheet1/A1`（1-based）；
 *   props 为 key=value，经 `--prop` 数组直传（不经过 shell）；
 * - 另存新文件默认：先复制原文件到输出目录 `<name>-edited.<ext>`，仅编辑副本；
 *   原文件永不修改；`output_path` 可覆盖（仅允许输出目录或源文件同目录）；拒绝覆盖原文件；
 * - 校验与失败回退：变更类操作后执行 save + `validateOoxmlBuffer` 结构校验；
 *   任一步失败删除副本（原文件不动）并返回结构化错误；
 * - 缺 officecli / 非 docx/xlsx/pptx ⇒ 明确失败（env_unavailable / tool_error），不假成功。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { isPathWithin, resolveOutputDir } from '@openliri/infra/environment';
import { validateOoxmlBuffer } from '@openliri/infra/media/doc/officeOoxmlValidation';
import type {
  Tool,
  ToolParam,
  ToolUseContext,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolExecutionStatus,
  type ToolFailureKind,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { resolveNativeBinary } from '../detection/OfficeCLIDetector';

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

export interface OfficeEditToolDeps {
  /** 测试注入：替代真实 officecli 执行 */
  runner?: OfficeEditRunner;
  /** 测试注入：检测 officecli 是否可用 */
  isAvailable?: () => Promise<boolean>;
  /** 测试注入：输出目录解析 */
  resolveOutputDir?: () => string;
}

const execFileAsync = promisify(execFile) as unknown as (
  file: string,
  args: readonly string[],
  options?: {
    encoding?: BufferEncoding;
    timeout?: number;
    windowsHide?: boolean;
    maxBuffer?: number;
  }
) => Promise<{ stdout: string; stderr: string }>;

/** 从 officecli 失败输出（JSON 信封）提取可读错误；非 JSON 返回 null */
function extractOfficeCliError(stdout: string): string | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(stdout.slice(start)) as {
      error?: { error?: string; code?: string } | string;
    };
    const err = parsed.error;
    if (typeof err === 'string' && err.trim()) {
      return err.trim();
    }
    if (err && typeof err !== 'string' && typeof err.error === 'string') {
      const code = typeof err.code === 'string' ? ` (${err.code})` : '';
      return `${err.error}${code}`;
    }
    return null;
  } catch {
    // @ignore-catch — 非 JSON 输出由调用方回退到原文
    return null;
  }
}

async function defaultRunner(
  args: string[],
  timeoutMs: number = EDIT_TIMEOUT_MS
): Promise<OfficeEditRunResult> {
  const bin = resolveNativeBinary();
  if (!bin) {
    return {
      ok: false,
      error: '未找到 officecli 原生可执行文件（.cmd/.bat 脚本 shim 不受支持）',
    };
  }
  try {
    const { stdout } = await execFileAsync(bin, args, {
      encoding: 'utf-8',
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    const stdout = String(e.stdout ?? '').trim();
    const stderr = String(e.stderr ?? '').trim();
    // officecli 失败时错误详情常在 stdout 的 JSON 信封里（stderr 往往为空）；
    // 此前 `stderr ?? message` 会因空串短路导致错误信息丢失（只剩空串）。
    const detail =
      stderr ||
      extractOfficeCliError(stdout) ||
      stdout ||
      String(e.message ?? err);
    return {
      ok: false,
      stdout,
      error: detail.trim().slice(0, 500),
    };
  }
}

async function defaultIsAvailable(): Promise<boolean> {
  const bin = resolveNativeBinary();
  if (!bin) return false;
  try {
    await execFileAsync(bin, ['--version'], {
      encoding: 'utf-8',
      timeout: 3000,
      windowsHide: true,
    });
    return true;
  } catch {
    // @ignore-catch — 版本探测失败即视为不可用
    return false;
  }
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
      'officecli 操作：get（取节点，只读）/ query（按选择器查，只读）/ set（改属性）/ add / remove / move / swap / validate（结构校验，只读）/ view（概览，只读）/ batch（批量，需 commands）/ help（查询元素类型/属性 schema，只读）',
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
      'add 的元素类型或 help 查询的元素：docx 如 p / table / picture / comment（批注）/ footnote（脚注）/ header / footer / style / chart / textbox；pptx 如 slide / shape / textbox / notes（演讲者备注）/ chart / table / picture；xlsx 如 sheet / row / column / cell / comment / chart / conditionalformatting / validation / table',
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
      'set/add 的属性键值（key=value，如 { text: "新内容", bold: true }）',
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
    name: 'output_path',
    type: 'string',
    description:
      '另存路径（仅变更类操作；只读操作忽略此参数，不产生副本）；默认写入全局输出目录 <name>-edited.<ext>；禁止覆盖原文件',
    required: false,
  },
  {
    name: 'overwrite',
    type: 'boolean',
    description: '另存目标已存在时是否允许覆盖（默认 false，不影响原文件）',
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
      '局部编辑既有 Office 文档（docx/xlsx/pptx）：基于本机 officecli 的 get/query/set/add/remove/move/swap/validate/view/batch/help。' +
      '支持批注、脚注、页眉页脚、样式、图表、演讲者备注等复杂元素（属性用法可用 op=help 查 schema）。' +
      '只读操作（get/query/validate/view/help）直接读源文件，不生成副本；' +
      '变更类操作默认先把原文件复制到全局输出目录 <name>-edited.<ext> 后仅编辑副本（原文件永不修改）；' +
      '变更后自动 save 并做 OOXML 结构校验，失败删除副本。缺 officecli 时明确报 env_unavailable，不重建 Markdown 冒充编辑。',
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

    async execute(input: Record<string, unknown>, _context?: ToolUseContext) {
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

      if (!(await isAvailable())) {
        return failure(
          '未安装或无法运行 officecli：无法局部编辑既有文档（请先安装 officecli；或改用 doc_generate 重建，但不会保留原格式）',
          'env_unavailable',
          startedAt
        );
      }

      if (editOp === 'help') {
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
      let dest = source;
      if (!readOnly) {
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

      let copied = false;
      try {
        if (!readOnly) {
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(source, dest);
          copied = true;
        }

        const built = buildCommandArgs(editOp, dest, input);
        if (!Array.isArray(built)) {
          throw new Error(built.error);
        }
        const runResult = await runner(built);
        if (!runResult.ok) {
          throw new Error(
            `officecli ${editOp} 失败：${runResult.error ?? '未知错误'}`
          );
        }

        if (MUTATION_OPS.has(editOp)) {
          const saved = await runner(['save', dest, '--json']);
          if (!saved.ok) {
            throw new Error(`保存编辑失败：${saved.error ?? '未知错误'}`);
          }
          const validated = validateOoxmlBuffer(readFileSync(dest), {
            format: ext.slice(1) as 'docx' | 'xlsx' | 'pptx',
          });
          if (!validated.valid) {
            const codes = validated.issues.map((i) => i.code).join(', ');
            throw new Error(`编辑后 OOXML 结构校验失败：${codes || 'unknown'}`);
          }
        }
        // 释放 officecli resident（Windows 下保持句柄会阻止临时目录清理）；best-effort
        await runner(['close', dest, '--json']);

        const output = [
          readOnly
            ? `已读取源文件（${editOp}，只读、未生成副本）：${dest}`
            : `已对副本执行 ${editOp}：${dest}`,
          ...(readOnly ? [] : [`原文件未修改：${source}`]),
          ...(runResult.stdout ? [runResult.stdout] : []),
        ].join('\n');
        return {
          status: ToolExecutionStatus.SUCCESS,
          data: {
            success: true,
            sourcePath: source,
            filePath: dest,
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
        if (copied) {
          try {
            rmSync(dest, { force: true });
          } catch {
            // @ignore-catch — 失败副本清理失败不覆盖主错误
          }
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

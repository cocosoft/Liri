/**
 * 摄像头采集工具（P0，2026-12-16）
 *
 * 支持 list / snapshot / record：
 * - 设备枚举与采集统一走 ffmpeg（Windows dshow / Linux v4l2 / macOS avfoundation）；
 * - device 必须命中枚举白名单，拒绝危险字符（虽然使用 argv spawn，不经过 shell）；
 * - 录像时长硬上限 60 秒；失败明确归因，不返回假成功；
 * - 属高敏感外部操作：riskClass=external，由统一审批链在调用前询问用户；
 *   每次 snapshot / record 记录审计日志（metadata + logger）。
 */
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdirSync, statSync } from 'fs';
import { dirname, isAbsolute, join, resolve, sep } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { resolveOutputDir } from '@openliri/infra/environment';
import { parseDshowDevices } from '@openliri/infra/media/dshowDevices';
import {
  Tool,
  ToolInfo,
  ToolTag,
  ToolValidationResult,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { CAMERA_OUTPUT_JSON_SCHEMA, CameraOutputSchema } from './schemas';
import {
  CAMERA_MAX_RECORD_SECS,
  CAMERA_TOOL_ALIASES,
  CAMERA_TOOL_DESCRIPTION,
  CAMERA_TOOL_NAME,
  CAMERA_TOOL_SEARCH_HINT,
  CAMERA_TOOL_SEARCH_TIPS,
} from './constants';

const logger = getLogger('tools:camera');
const execFileAsync = promisify(execFile);

export interface CameraExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code?: string;
}

export type CameraRunner = (
  args: string[],
  timeoutMs: number
) => Promise<CameraExecResult>;

export interface CameraToolDeps {
  platform?: NodeJS.Platform;
  runFfmpeg?: CameraRunner;
  outputDir?: string;
  now?: () => number;
}

interface VideoDevice {
  name: string;
  kind: 'video';
}

const CAMERA_PARAMS = [
  {
    name: 'action',
    type: 'string' as const,
    description: '操作类型：list 枚举设备，snapshot 拍照，record 限时录像',
    required: true,
    enum: ['list', 'snapshot', 'record'],
  },
  {
    name: 'device',
    type: 'string' as const,
    description: '摄像头设备名（来自 list；缺省取枚举到的第一个）',
    required: false,
  },
  {
    name: 'durationSecs',
    type: 'number' as const,
    description: '录像时长（秒），默认 5，上限 60',
    required: false,
    default: 5,
  },
  {
    name: 'output',
    type: 'string' as const,
    description: '输出路径；缺省写入全局输出目录（~/.pyapp/output/）',
    required: false,
  },
];

async function defaultRunFfmpeg(
  args: string[],
  timeoutMs: number
): Promise<CameraExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync('ffmpeg', args, {
      timeout: timeoutMs,
      encoding: 'utf-8',
      windowsHide: true,
    });
    return { ok: true, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const e = error as {
      code?: string | number;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    return {
      ok: false,
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? '') || String(e.message ?? ''),
      ...(typeof e.code === 'string' ? { code: e.code } : {}),
    };
  }
}

export class CameraTool implements Tool {
  name = CAMERA_TOOL_NAME;
  readonly riskClass = 'external' as const;
  outputSchema = CameraOutputSchema;
  outputJsonSchema = CAMERA_OUTPUT_JSON_SCHEMA;
  description = CAMERA_TOOL_DESCRIPTION;
  params = CAMERA_PARAMS;
  searchHint = CAMERA_TOOL_SEARCH_HINT;
  aliases = CAMERA_TOOL_ALIASES;

  /** 按动作分档：list 只读免问；snapshot/record 采集外部设备 ⇒ external（需审批） */
  riskClassFor(input: Record<string, unknown>): 'read' | 'external' {
    return input.action === 'list' ? 'read' : 'external';
  }

  private readonly platform: NodeJS.Platform;
  private readonly runFfmpeg: CameraRunner;
  /** 仅保存显式注入的输出目录；未注入时在采集时解析当前 resolveOutputDir() */
  private readonly configuredOutputDir?: string;
  private readonly now: () => number;

  constructor(deps: CameraToolDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.runFfmpeg = deps.runFfmpeg ?? defaultRunFfmpeg;
    this.configuredOutputDir = deps.outputDir;
    this.now = deps.now ?? (() => Date.now());
  }

  private failResult(
    error: string,
    errorOutput: string,
    metadata: Record<string, unknown> = {},
    data: unknown = null
  ): ToolResult {
    return {
      status: ToolExecutionStatus.FAILURE,
      data,
      error,
      executionTime: 0,
      output: '',
      errorOutput,
      metadata,
      executionId: `camera-${this.now()}`,
      toolName: this.name,
      timestamp: this.now(),
    };
  }

  private async listVideoDevices(): Promise<{
    devices: VideoDevice[];
    error?: string;
  }> {
    if (this.platform === 'win32') {
      const res = await this.runFfmpeg(
        ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
        5000
      );
      if (res.code === 'ENOENT') {
        return { devices: [], error: '未检测到 ffmpeg，请安装 ffmpeg 后重试' };
      }
      const output = `${res.stderr}\n${res.stdout}`;
      const devices = parseDshowDevices(output)
        .filter((d) => d.kind === 'video')
        .map((d) => ({ name: d.name, kind: 'video' as const }));
      return devices.length > 0
        ? { devices }
        : { devices, error: '未检测到摄像头设备' };
    }

    if (this.platform === 'linux') {
      // Linux 下直接列 /dev/video*，不依赖额外工具
      const { readdirSync } = await import('fs');
      try {
        const devices = readdirSync('/dev')
          .filter((name) => /^video\d+$/.test(name))
          .sort()
          .map((name) => ({ name: `/dev/${name}`, kind: 'video' as const }));
        return devices.length > 0
          ? { devices }
          : { devices, error: '未检测到摄像头设备' };
      } catch {
        return { devices: [], error: '未检测到摄像头设备' };
      }
    }

    if (this.platform === 'darwin') {
      const res = await this.runFfmpeg(
        [
          '-hide_banner',
          '-f',
          'avfoundation',
          '-list_devices',
          'true',
          '-i',
          '',
        ],
        5000
      );
      if (res.code === 'ENOENT') {
        return { devices: [], error: '未检测到 ffmpeg，请安装 ffmpeg 后重试' };
      }
      const output = `${res.stderr}\n${res.stdout}`;
      const devices: VideoDevice[] = [];
      let inVideoSection = false;
      for (const line of output.split(/\r?\n/)) {
        if (line.includes('AVFoundation video devices')) {
          inVideoSection = true;
          continue;
        }
        if (line.includes('AVFoundation audio devices')) {
          inVideoSection = false;
          continue;
        }
        if (!inVideoSection) continue;
        const m = line.match(/\[(\d+)\]\s+(.+)$/);
        if (m) devices.push({ name: m[2]!.trim(), kind: 'video' });
      }
      return devices.length > 0
        ? { devices }
        : { devices, error: '未检测到摄像头设备' };
    }

    return { devices: [], error: `不支持的平台: ${this.platform}` };
  }

  private buildCaptureArgs(
    action: 'snapshot' | 'record',
    device: string,
    output: string,
    durationSecs: number
  ): string[] {
    const tail =
      action === 'snapshot' ? ['-frames:v', '1'] : ['-t', String(durationSecs)];
    if (this.platform === 'win32') {
      return [
        '-hide_banner',
        '-y',
        '-f',
        'dshow',
        '-i',
        `video=${device}`,
        ...tail,
        output,
      ];
    }
    if (this.platform === 'linux') {
      return [
        '-hide_banner',
        '-y',
        '-f',
        'v4l2',
        '-i',
        device.startsWith('/dev/') ? device : `/dev/video${device}`,
        ...tail,
        output,
      ];
    }
    return [
      '-hide_banner',
      '-y',
      '-f',
      'avfoundation',
      '-i',
      `${device}:none`,
      ...tail,
      output,
    ];
  }

  async execute(
    input: Record<string, unknown>,
    _context?: ToolUseContext
  ): Promise<ToolResult> {
    const action = input.action as string;
    try {
      if (action === 'list') return await this.handleList();
      if (action === 'snapshot' || action === 'record') {
        return await this.handleCapture(action, input);
      }
      return this.failResult(
        `Unknown action: ${action}`,
        `未知操作: ${action}`
      );
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      void handleError(error, {
        module: 'tools:camera',
        action: action || 'missing_action',
      });
      return this.failResult(errorMsg, `摄像头操作失败: ${errorMsg}`);
    }
  }

  private async handleList(): Promise<ToolResult> {
    const { devices, error } = await this.listVideoDevices();
    if (error) {
      return this.failResult(error, error, {}, { action: 'list', devices: [] });
    }
    return {
      status: ToolExecutionStatus.SUCCESS,
      data: { action: 'list', devices },
      error: undefined,
      executionTime: 0,
      output: `检测到 ${devices.length} 个摄像头设备`,
      errorOutput: '',
      metadata: { action: 'list', count: devices.length },
      executionId: `camera-list-${this.now()}`,
      toolName: this.name,
      timestamp: this.now(),
    };
  }

  private async handleCapture(
    action: 'snapshot' | 'record',
    input: Record<string, unknown>
  ): Promise<ToolResult> {
    const listed = await this.listVideoDevices();
    if (listed.devices.length === 0) {
      return this.failResult(
        listed.error ?? '未检测到摄像头设备',
        listed.error ?? '未检测到摄像头设备'
      );
    }

    const requestedDevice =
      typeof input.device === 'string' ? input.device.trim() : '';
    if (requestedDevice && /["';\r\n]/.test(requestedDevice)) {
      return this.failResult(
        'device 参数包含非法字符',
        'device 参数包含非法字符'
      );
    }
    if (
      requestedDevice &&
      !listed.devices.some((d) => d.name === requestedDevice)
    ) {
      return this.failResult(
        `设备不在可用列表: ${requestedDevice}`,
        `未找到摄像头设备: ${requestedDevice}`
      );
    }
    const device = requestedDevice || listed.devices[0]!.name;

    let durationSecs = 5;
    if (action === 'record') {
      const raw = input.durationSecs ?? 5;
      durationSecs = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(durationSecs) || durationSecs <= 0) {
        return this.failResult('durationSecs 必须为正数', '录像时长必须为正数');
      }
      if (durationSecs > CAMERA_MAX_RECORD_SECS) {
        return this.failResult(
          `录像时长上限为 ${CAMERA_MAX_RECORD_SECS} 秒`,
          `录像时长不能超过 ${CAMERA_MAX_RECORD_SECS} 秒`
        );
      }
    }

    const defaultName = `${action}-${this.now()}.${action === 'snapshot' ? 'jpg' : 'mp4'}`;
    // #2401：输出路径白名单限制在媒体输出目录内，禁止越界/覆盖任意文件
    const outputRoot = resolve(this.configuredOutputDir ?? resolveOutputDir());
    const rawOutput =
      typeof input.output === 'string' && input.output.trim()
        ? input.output.trim()
        : defaultName;
    const output = isAbsolute(rawOutput)
      ? resolve(rawOutput)
      : resolve(outputRoot, rawOutput);
    if (output === outputRoot || !output.startsWith(outputRoot + sep)) {
      return this.failResult(
        `output 必须位于媒体输出目录内: ${outputRoot}`,
        `输出路径越界: ${rawOutput}`
      );
    }
    mkdirSync(dirname(output), { recursive: true });

    const args = this.buildCaptureArgs(action, device, output, durationSecs);
    const timeoutMs = action === 'record' ? durationSecs * 1000 + 30000 : 30000;
    const res = await this.runFfmpeg(args, timeoutMs);
    if (res.code === 'ENOENT') {
      return this.failResult(
        '未检测到 ffmpeg，请安装 ffmpeg 后重试',
        '未检测到 ffmpeg'
      );
    }
    if (!res.ok) {
      const detail = res.stderr.trim() || 'ffmpeg 执行失败';
      return this.failResult(
        `摄像头采集失败（设备可能被占用或权限不足）：${detail}`,
        `摄像头采集失败: ${detail}`
      );
    }

    let size = 0;
    try {
      const stat = statSync(output);
      size = stat.isFile() ? stat.size : 0;
    } catch {
      size = 0;
    }
    if (size <= 0) {
      return this.failResult(
        `摄像头采集失败：输出文件未生成或为空: ${output}`,
        '摄像头输出文件为空'
      );
    }

    const ts = this.now();
    const durationMs =
      action === 'record' ? Math.round(durationSecs * 1000) : undefined;
    const audit = {
      tool: 'camera',
      action,
      device,
      outputPath: output,
      ts,
    };
    logger.info('camera.capture', audit);
    return {
      status: ToolExecutionStatus.SUCCESS,
      data: {
        action,
        file: output,
        device,
        ...(durationMs !== undefined ? { durationMs } : {}),
        capturedAt: ts,
      },
      error: undefined,
      executionTime: 0,
      output:
        action === 'snapshot' ? `拍照成功: ${output}` : `录像成功: ${output}`,
      errorOutput: '',
      metadata: { ...audit, size },
      executionId: `camera-${action}-${ts}`,
      toolName: this.name,
      timestamp: ts,
    };
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      enabled: true,
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
      tags: [ToolTag.AI],
      aliases: CAMERA_TOOL_ALIASES,
      searchTips: CAMERA_TOOL_SEARCH_TIPS,
    };
  }

  isEnabled(): boolean {
    return true;
  }

  isReadOnly(input?: Record<string, unknown>): boolean {
    return input?.action === 'list';
  }

  isDestructive(): boolean {
    return false;
  }

  isConcurrencySafe(): boolean {
    return false;
  }

  validateInput(input: Record<string, unknown>): ToolValidationResult {
    if (!input.action) {
      return { result: false, message: 'Missing required parameter: action' };
    }
    const validActions = ['list', 'snapshot', 'record'];
    if (!validActions.includes(input.action as string)) {
      return {
        result: false,
        message: `action must be one of: ${validActions.join(', ')}`,
      };
    }
    return { result: true };
  }

  userFacingName(input?: Partial<Record<string, unknown>>): string {
    const action = input?.action as string;
    if (action === 'snapshot') return 'Camera (Snapshot)';
    if (action === 'record') return 'Camera (Recording)';
    return 'Camera';
  }

  getActivityDescription(
    input?: Partial<Record<string, unknown>>
  ): string | null {
    const action = input?.action as string;
    if (action === 'list') return 'Listing camera devices';
    if (action === 'snapshot') return 'Taking a camera snapshot';
    if (action === 'record') return 'Recording camera video';
    return null;
  }

  getToolUseSummary(input?: Partial<Record<string, unknown>>): string | null {
    const action = input?.action as string;
    if (action === 'list') return 'List camera devices';
    if (action === 'snapshot') return 'Take camera snapshot';
    if (action === 'record') return 'Record camera video';
    return null;
  }
}

export function createCameraTool(deps?: CameraToolDeps): CameraTool {
  return new CameraTool(deps);
}

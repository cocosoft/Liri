/**
 * Tasks 命令格式化辅助（P2 切片 9 / issue #1410 自 tasks.ts 抽出）
 */
import type {
  BackgroundTaskInfo,
  BackgroundTaskStatus,
} from '@modules/tasks/types.js';
import { ANSI_RESET } from '@openliri/infra/constants';
/**
 * 格式化时长
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

/**
 * 格式化年龄
 */
export function formatAge(timestamp: number): string {
  const seconds = Math.floor((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

/**
 * 状态图标
 */
export function statusIcon(status: BackgroundTaskStatus): string {
  switch (status) {
    case 'running':
      return '●';
    case 'completed':
      return '✓';
    case 'failed':
      return '✗';
    case 'aborted':
      return '○';
    case 'pending':
      return '◌';
    default:
      return '?';
  }
}

/**
 * 状态颜色（ANSI）
 */
export function statusColor(status: BackgroundTaskStatus): string {
  switch (status) {
    case 'running':
      return '\x1b[36m';
    case 'completed':
      return '\x1b[32m';
    case 'failed':
      return '\x1b[31m';
    case 'aborted':
      return '\x1b[33m';
    case 'pending':
      return '\x1b[90m';
    default:
      return '\x1b[0m';
  }
}

/**
 * 构建统计头部
 */
export function buildStatsHeader(tasks: BackgroundTaskInfo[]): string {
  const running = tasks.filter((t) => t.status === 'running').length;
  const pending = tasks.filter((t) => t.status === 'pending').length;
  const completed = tasks.filter((t) => t.status === 'completed').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const aborted = tasks.filter((t) => t.status === 'aborted').length;
  const total = tasks.length;

  const parts: string[] = [];
  if (total > 0) parts.push(`总计 ${total}`);
  if (running > 0) parts.push(`${statusIcon('running')} 运行中 ${running}`);
  if (pending > 0) parts.push(`${statusIcon('pending')} 等待中 ${pending}`);
  if (completed > 0)
    parts.push(`${statusIcon('completed')} 已完成 ${completed}`);
  if (failed > 0) parts.push(`${statusIcon('failed')} 失败 ${failed}`);
  if (aborted > 0) parts.push(`${statusIcon('aborted')} 已中断 ${aborted}`);

  return `后台任务 — ${parts.join(' | ')}`;
}

/**
 * 按任务类型分组显示（新增 P3-3.3 增强）
 */
export function formatTypeGroups(
  tasks: BackgroundTaskInfo[],
  limit?: number
): string {
  const typeMap = new Map<string, BackgroundTaskInfo[]>();
  for (const task of tasks) {
    const type = task.taskType || task.agentType || 'unknown';
    if (!typeMap.has(type)) typeMap.set(type, []);
    typeMap.get(type)!.push(task);
  }

  const lines: string[] = [];
  let shown = 0;

  for (const [type, typeTasks] of typeMap) {
    if (limit !== undefined && shown >= limit) break;
    lines.push(`\n  ${type} (${typeTasks.length}):`);
    for (const task of typeTasks) {
      if (limit !== undefined && shown >= limit) break;
      const icon = statusIcon(task.status);
      const color = statusColor(task.status);
      const sid = task.taskId.substring(0, 8);
      const desc = task.description || '无描述';
      const age = formatAge(task.createdAt);

      let extra = '';
      if (task.ownerKey) extra += ` owner:${task.ownerKey}`;
      if (task.sessionKey) {
        const shortSess = task.sessionKey.substring(0, 12);
        extra += ` sess:${shortSess}`;
      }

      let elapsed = '';
      if (task.status === 'running' && task.startedAt) {
        elapsed = ` ${formatDuration(Date.now() - task.startedAt)}`;
      } else if (task.completedAt && task.startedAt) {
        elapsed = ` ${formatDuration(task.completedAt - task.startedAt)}`;
      }

      lines.push(
        `    ${color}${icon}${ANSI_RESET} [${sid}] ${desc} (${age}${elapsed})${extra}`
      );
      shown++;
    }
  }

  return lines.join('\n');
}

/**
 * 按状态分组显示任务列表
 */
export function formatTaskGroups(
  tasks: BackgroundTaskInfo[],
  limit?: number
): string {
  const groups: {
    label: string;
    statuses: BackgroundTaskStatus[];
    tasks: BackgroundTaskInfo[];
  }[] = [
    { label: '运行中', statuses: ['running'], tasks: [] },
    { label: '等待中', statuses: ['pending'], tasks: [] },
    { label: '已完成', statuses: ['completed'], tasks: [] },
    { label: '失败', statuses: ['failed'], tasks: [] },
    { label: '已中断', statuses: ['aborted'], tasks: [] },
  ];

  for (const task of tasks) {
    const group = groups.find((g) => g.statuses.includes(task.status));
    if (group) group.tasks.push(task);
  }

  const lines: string[] = [];
  let shown = 0;

  for (const group of groups) {
    if (group.tasks.length === 0) continue;

    lines.push(`\n  ${group.label} (${group.tasks.length}):`);

    for (const task of group.tasks) {
      if (limit !== undefined && shown >= limit) break;

      const icon = statusIcon(task.status);
      const color = statusColor(task.status);
      const sid = task.taskId.substring(0, 8);
      const desc = task.description || '无描述';
      const agentInfo = task.agentName || task.agentType || 'unknown';

      let elapsed = '';
      if (task.status === 'running' && task.startedAt) {
        elapsed = ` ${formatDuration(Date.now() - task.startedAt)}`;
      } else if (task.completedAt && task.startedAt) {
        elapsed = ` ${formatDuration(task.completedAt - task.startedAt)}`;
      } else if (task.completedAt) {
        elapsed = ` ${formatAge(task.completedAt)}`;
      }

      const age = formatAge(task.createdAt);
      const progress = task.progressMessage ? ` — ${task.progressMessage}` : '';

      lines.push(
        `    ${color}${icon}${ANSI_RESET} [${sid}] ${desc} (${agentInfo}, ${age}${elapsed})${progress}`
      );
      shown++;
    }
  }

  return lines.join('\n');
}

/**
 * 格式化单任务详情
 */
export function formatTaskDetail(task: BackgroundTaskInfo): string {
  const lines: string[] = [];
  const color = statusColor(task.status);
  const icon = statusIcon(task.status);

  lines.push(`${color}${icon}${ANSI_RESET} 任务详情`);
  lines.push('─'.repeat(50));
  lines.push(`  ID:          ${task.taskId}`);
  if (task.taskType) {
    lines.push(` 来源路由:    ${task.taskType}`);
  }
  lines.push(
    `  Agent:       ${task.agentName || 'unknown'} (${task.agentType || 'unknown'})`
  );
  lines.push(` 描述:        ${task.description || '无'}`);
  lines.push(` 状态:        ${color}${task.status}${ANSI_RESET}`);
  if (task.ownerKey) {
    lines.push(` 归属:        ${task.ownerKey}`);
  }
  if (task.sessionKey) {
    lines.push(` 会话:        ${task.sessionKey}`);
  }
  lines.push(
    ` 创建时间:    ${new Date(task.createdAt).toLocaleString()} (${formatAge(task.createdAt)}前)`
  );

  if (task.startedAt) {
    lines.push(` 开始时间:    ${new Date(task.startedAt).toLocaleString()}`);
  }

  if (task.completedAt) {
    lines.push(` 完成时间:    ${new Date(task.completedAt).toLocaleString()}`);
  }

  if (task.startedAt) {
    const end = task.completedAt || Date.now();
    lines.push(` 耗时:        ${formatDuration(end - task.startedAt)}`);
  }

  if (task.progressMessage) {
    lines.push(` 进度:        ${task.progressMessage}`);
  }

  if (task.tokenUsage) {
    const tu = task.tokenUsage;
    lines.push(
      ` Token 用量:  ${tu.totalTokens} (prompt: ${tu.promptTokens}, completion: ${tu.completionTokens})`
    );
  }

  if (task.result) {
    const preview =
      task.result.length > 200
        ? task.result.substring(0, 200) + '...'
        : task.result;
    lines.push(` 结果:        ${preview}`);
  }

  if (task.error) {
    lines.push('');
    lines.push(` 错误详情:`);
    lines.push(` ──────────────────────────────────────────`);
    lines.push(` ${task.error}`);
    lines.push(` ──────────────────────────────────────────`);
  }

  if (task.status === 'running' && task.startedAt) {
    const elapsed = Date.now() - task.startedAt;
    lines.push('');
    lines.push(` 运行中...    ${formatDuration(elapsed)}`);

    if (elapsed > 10000) {
      const estimated = Math.min(elapsed, 300000);
      const barW = 20;
      const filled = Math.round((estimated / 300000) * barW);
      lines.push(
        ` 进度:        [${'█'.repeat(filled)}${'░'.repeat(barW - filled)}] ${Math.min(Math.round((estimated / 300000) * 100), 100)}%`
      );
    }
  }

  lines.push('─'.repeat(50));

  return lines.join('\n');
}

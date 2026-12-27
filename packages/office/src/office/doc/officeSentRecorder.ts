/**
 * 已发送邮件记录器
 * 持久化到 ~/.pyapp/office/sent.json，保留最近 500 条
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolvePyappHome } from '@openliri/infra/environment';

const MAX_ENTRIES = 500;

/** 已发送邮件条目 */
export interface SentMailEntry {
  messageId: string;
  to: string;
  subject: string;
  sentAt: string;
}

/**
 * 获取已发送记录文件路径
 */
function getSentPath(): string {
  const dir = path.join(resolvePyappHome(), 'office');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'sent.json');
}

/** 校验已发送记录条目形状（过滤损坏/非数组写入的脏条目） */
function isValidSentMailEntry(value: unknown): value is SentMailEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<SentMailEntry>;
  return (
    typeof entry.messageId === 'string' &&
    entry.messageId.length > 0 &&
    typeof entry.to === 'string' &&
    typeof entry.subject === 'string' &&
    typeof entry.sentAt === 'string'
  );
}

/** 读取 sent.json 并校验结构；损坏/非数组标记 corrupt 供写入前备份 */
function readSentList(filePath: string): {
  entries: SentMailEntry[];
  corrupt: boolean;
} {
  if (!fs.existsSync(filePath)) return { entries: [], corrupt: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    if (!Array.isArray(parsed)) return { entries: [], corrupt: true };
    return {
      entries: parsed.filter(isValidSentMailEntry),
      corrupt: false,
    };
  } catch {
    return { entries: [], corrupt: true };
  }
}

/** 损坏的 sent.json 写入前备份，避免历史记录静默丢失 */
function backupCorruptSentFile(filePath: string): void {
  try {
    const backupPath = `${filePath}.corrupt-${Date.now()}.bak`;
    fs.copyFileSync(filePath, backupPath);
  } catch {
    /* 备份失败不阻断新记录写入 */
  }
}

/**
 * 记录一封已发送邮件
 */
export function recordSentMail(entry: {
  to: string;
  subject: string;
  messageId?: string;
}): void {
  const filePath = getSentPath();
  const { entries, corrupt } = readSentList(filePath);
  if (corrupt) backupCorruptSentFile(filePath);
  const sentList = [...entries];

  sentList.unshift({
    messageId: entry.messageId || `sent-${Date.now()}`,
    to: entry.to,
    subject: entry.subject,
    sentAt: new Date().toISOString(),
  });

  // 保留最近 N 条
  if (sentList.length > MAX_ENTRIES) {
    sentList.length = MAX_ENTRIES;
  }

  fs.writeFileSync(filePath, JSON.stringify(sentList, null, 2), 'utf-8');
}

/**
 * 获取已发送邮件列表
 */
export function getSentMails(): SentMailEntry[] {
  return readSentList(getSentPath()).entries;
}

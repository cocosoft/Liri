#!/usr/bin/env bun
/**
 * 提取 L3 golden 标本（脱敏事件骨架）—— S5 的一次性/可重跑工具
 *
 * 上位方案：`dev_docs/20261130/长链路执行治理体系-方案.md` §4.1。
 * 裁定：D2 = A（脱敏后入库 `.trae/fixtures/golden/**`，CI 可跑）。
 *
 * 输入：真实会话 `events.jsonl`（默认 `<home>/.pyapp/data/sessions/<分区>/<sessionId>/events.jsonl`）
 * 输出：`.trae/fixtures/golden/<标本>/events.jsonl` + `meta.json`
 *
 * **脱敏边界**：只保留事件骨架（类型 / 序号 / 轮次 / 调用序号 / 参数字段数 / 失败分型 /
 * 压缩阶段与 token 数 / 终止原因）。消息正文、工具参数值、工具结果、文件路径、消息 ID
 * 一律不落盘（`normalizeEvents` 白名单拷贝）。
 *
 * 用法：
 *   bun run scripts/extract-golden-fixtures.ts
 *   bun run scripts/extract-golden-fixtures.ts --sessions-root=<dir> --out=<dir>
 *
 * 退出码：0 = 全部提取成功；1 = 任一标本缺失 / 解析失败（不得静默跳过，AR-3）。
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { normalizeEvents, type RawEvent } from './lib/goldenReadings';
import { GOLDEN_SPECIMENS } from './lib/goldenSpecimens';

const REPO_ROOT = resolve(import.meta.dir, '..');

const SPECIMENS = GOLDEN_SPECIMENS;

function argValue(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const sessionsRoot = resolve(
  argValue('sessions-root') ?? join(homedir(), '.pyapp', 'data', 'sessions')
);
const outRoot = resolve(
  argValue('out') ?? join(REPO_ROOT, '.trae', 'fixtures', 'golden')
);

/** 在 `sessions/<分区>/<sessionId>` 中定位会话目录（分区名随工作区哈希变化）。 */
function findSessionDir(sessionId: string): string | null {
  if (!existsSync(sessionsRoot)) return null;
  for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(sessionsRoot, entry.name, sessionId);
    if (existsSync(join(candidate, 'events.jsonl'))) return candidate;
  }
  // 兼容 `sessions/<sessionId>` 平铺布局
  const direct = join(sessionsRoot, sessionId);
  return existsSync(join(direct, 'events.jsonl')) ? direct : null;
}

function readRawEvents(path: string): RawEvent[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line, i) => {
      try {
        return JSON.parse(line) as RawEvent;
      } catch (err) {
        // 不得静默跳过：损坏行意味着「标本 ≠ 真实事件流」，提取结果不可信。
        throw new Error(`events.jsonl 第 ${i + 1} 行无法解析: ${String(err)}`);
      }
    });
}

const failures: string[] = [];
let extracted = 0;

for (const spec of SPECIMENS) {
  const sessionDir = findSessionDir(spec.sessionId);
  if (!sessionDir) {
    failures.push(
      `${spec.name}: 找不到会话 ${spec.sessionId}（根 ${sessionsRoot}）`
    );
    continue;
  }
  const raw = readRawEvents(join(sessionDir, 'events.jsonl'));
  const events = normalizeEvents(raw);

  const dir = join(outRoot, spec.name);
  mkdirSync(dir, { recursive: true });
  const lines = events.map((ev) => JSON.stringify(ev));
  const tooLong = lines.findIndex((line) => line.length > 300);
  if (tooLong >= 0) {
    throw new Error(
      `${spec.name}: 第 ${tooLong + 1} 行骨架超过 300 字符（疑似把正文写进了 fixtures）`
    );
  }
  writeFileSync(join(dir, 'events.jsonl'), `${lines.join('\n')}\n`, 'utf8');

  const meta = {
    specimen: spec.name,
    schemaVersion: 1,
    sourceSessionId: spec.sessionId,
    eventCount: events.length,
    purpose: spec.purpose,
    redaction:
      '仅事件骨架：类型/序号/轮次/调用序号/参数字段数/失败分型/压缩阶段与 token/终止原因；不含正文、参数值、结果、路径与消息 ID。',
  };
  writeFileSync(
    join(dir, 'meta.json'),
    `${JSON.stringify(meta, null, 2)}\n`,
    'utf8'
  );
  extracted += 1;
  console.log(`✅ ${spec.name}: ${events.length} 事件 → ${dir}`);
}

if (failures.length > 0) {
  console.error('❌ 提取失败:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`✅ 完成：${extracted}/${SPECIMENS.length} 标本 → ${outRoot}`);

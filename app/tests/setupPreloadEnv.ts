/**
 * 最早 preload：只依赖 Node 内置模块，同步设置临时数据根。
 * 必须在任何 app/packages 模块（尤其是 ConfigManager）被 import 之前完成。
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEY = 'LIRI_HOME';
const PREFIX = 'liri-test-home-';

// 统一临时目录为真实路径（macOS `/var` → `/private/var`、Windows 8.3 短路径）。
const rawTmp = tmpdir();
try {
  const canonicalTmp = realpathSync.native(rawTmp);
  if (canonicalTmp !== rawTmp) {
    process.env.TMPDIR = canonicalTmp;
    process.env.TEMP = canonicalTmp;
    process.env.TMP = canonicalTmp;
  }
} catch {
  // @ignore-catch: 无法解析时沿用系统临时目录
}

const tempHome = mkdtempSync(join(tmpdir(), PREFIX));
process.env[KEY] = tempHome;
// #2703：同时显式隔离 LIRI_DATA_DIR（锁/快照/事件日志等默认数据根），
// 避免 Windows 写隔离/Low IL 下测试落盘到真实 ~/.pyapp/data/locks|snapshots 触发 EPERM。
const tempDataDir = join(tempHome, 'data');
process.env.LIRI_DATA_DIR = tempDataDir;
// 供隔离接线用例核对 preload 原始根（不受用例临时改写 LIRI_HOME 影响）。
process.env.LIRI_TEST_PRELOAD_HOME = tempHome;
process.env.LIRI_TEST_PRELOAD_DATA_DIR = tempDataDir;

// #2927/O1-1：AgentTool tasks[]（AgentSwarm）门控默认关闭；大量既有 AgentTool
// 并行路径用例直接假定蜂群可执行 ⇒ 测试进程显式开启。门控默认值/关闭态由
// orchestrationCapabilities.test.ts 显式覆盖（用例内会切回 false 验证）。
process.env.FEATURE_PRO_SWARM = 'true';

process.on('exit', () => {
  try {
    rmSync(tempHome, { recursive: true, force: true });
  } catch {
    // @ignore-catch: 退出路径，清理失败无补救价值
  }
});

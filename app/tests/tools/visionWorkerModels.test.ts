// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * vision_worker.py 模型路径/校验回归（2026-12-25）：
 * YOLO 权重必须落到受管模型目录 `~/.pyapp/models`（不再下载到当前工作目录污染仓库），
 * 模型名需做路径穿越/空白校验，且 `.pt` 后缀与裸名共享同一缓存键。
 * 用假 ultralytics 模块探针验证，不加载真实模型。
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const WORKER_SCRIPT = path.join(
  REPO_ROOT,
  'packages/tool-runtime/src/tool-runtime/python/vision_worker.py'
);

function findPython(): string | null {
  for (const cmd of ['python', 'python3']) {
    try {
      const probe = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
      if (probe.status === 0) return cmd;
    } catch {
      /* 尝试下一个命令 */
    }
  }
  return null;
}

const pythonCmd = findPython();

const YOLO_PROBE = `
import importlib.util, json, sys, types

worker_path = sys.argv[1]
calls = []

class FakeYOLO:
    def __init__(self, model_path):
        calls.append(model_path)

ultralytics = types.ModuleType("ultralytics")
ultralytics.YOLO = FakeYOLO
sys.modules["ultralytics"] = ultralytics

spec = importlib.util.spec_from_file_location("vision_worker_under_test", worker_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
m1 = mod._get_cached_yolo_model("yolov8n")
m2 = mod._get_cached_yolo_model("yolov8n.pt")
bad_errors = []
for bad in ["../evil", "a/b", "bad name", ""]:
    try:
        mod._get_cached_yolo_model(bad)
    except Exception as e:
        bad_errors.append(type(e).__name__)
print(json.dumps({
    "calls": calls,
    "same": m1 is m2,
    "badErrorCount": len(bad_errors),
    "expected": str(__import__("pathlib").Path.home() / ".pyapp" / "models" / "yolov8n.pt"),
}))
`;

describe('vision_worker.py · YOLO 模型路径', () => {
  it('权重落 ~/.pyapp/models，裸名与 .pt 复用缓存，非法模型名拒绝', () => {
    if (!pythonCmd) return;
    const res = spawnSync(pythonCmd, ['-c', YOLO_PROBE, WORKER_SCRIPT], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`probe failed: ${res.stderr || res.stdout}`);
    }
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop()!) as {
      calls: string[];
      same: boolean;
      badErrorCount: number;
      expected: string;
    };
    expect(parsed.calls).toEqual([parsed.expected]);
    expect(parsed.same).toBe(true);
    expect(parsed.badErrorCount).toBe(4);
  });
});

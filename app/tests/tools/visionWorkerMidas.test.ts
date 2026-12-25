// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * vision_worker.py MiDaS 加载回归（2026-12-25 真机发现）：
 * MiDaS_small 内部会嵌套 `torch.hub.load("rwightman/gen-efficientnet-pytorch", ...)`，
 * 默认 `trust_repo="check"` 在非交互 worker 里会以 `Untrusted repository.` 失败。
 * 本用例用假 torch/timm 模块锁定：`_get_midas()` 必须先用 `trust_repo=True` 预取/信任
 * rwightman 依赖仓库，再以 `trust_repo=True` 加载 MiDaS_small（不发起网络/真实推理）。
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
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

const MIDAS_PROBE = `
import importlib.util, json, sys, types

worker_path = sys.argv[1]
calls = []

class FakeModel:
    def to(self, device):
        return self
    def eval(self):
        return self
    def parameters(self):
        return iter([])

def fake_load(repo, model, *args, **kwargs):
    calls.append({"repo": repo, "model": model, "trustRepo": kwargs.get("trust_repo")})
    if repo == "intel-isl/MiDaS" and model == "transforms":
        return types.SimpleNamespace(small_transform=lambda x: x)
    return FakeModel()

torch = types.ModuleType("torch")
torch.hub = types.SimpleNamespace(load=fake_load)
torch.device = lambda name: name
torch.cuda = types.SimpleNamespace(is_available=lambda: False)
sys.modules["torch"] = torch
sys.modules["timm"] = types.ModuleType("timm")

spec = importlib.util.spec_from_file_location("vision_worker_under_test", worker_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
model, transform = mod._get_midas()
print(json.dumps({
    "calls": calls,
    "hasModel": model is not None,
    "hasTransform": callable(transform),
}))
`;

describe('vision_worker.py · MiDaS 依赖仓库信任', () => {
  it('先 trust_repo=True 预取 rwightman 仓库，再 trust_repo=True 加载 MiDaS_small', () => {
    if (!pythonCmd) return;
    const res = spawnSync(pythonCmd, ['-c', MIDAS_PROBE, WORKER_SCRIPT], {
      encoding: 'utf8',
    });
    if (res.status !== 0) {
      throw new Error(`probe failed: ${res.stderr || res.stdout}`);
    }
    const parsed = JSON.parse(res.stdout.trim().split(/\r?\n/).pop()!) as {
      calls: Array<{ repo: string; model: string; trustRepo: boolean }>;
      hasModel: boolean;
      hasTransform: boolean;
    };
    expect(parsed.hasModel).toBe(true);
    expect(parsed.hasTransform).toBe(true);
    expect(parsed.calls[0]).toEqual({
      repo: 'rwightman/gen-efficientnet-pytorch',
      model: 'tf_efficientnet_lite3',
      trustRepo: true,
    });
    expect(
      parsed.calls.find(
        (c) => c.repo === 'intel-isl/MiDaS' && c.model === 'MiDaS_small'
      )
    ).toMatchObject({ trustRepo: true });
  });
});

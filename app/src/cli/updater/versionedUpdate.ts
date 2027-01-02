/**
 * #2671：外部 supervisor 主导的版本化热更新基础能力（纯文件/进程逻辑，不改业务运行时）。
 *
 * 布局（Windows 友好，不依赖可被锁定的符号链接）：
 *   <root>/versions/<buildId>/liri_terminal(.exe)
 *   <root>/current.json   -> { buildId, version, commit, activatedAt }
 *   <root>/previous.json  -> 上一版本（用于失败回滚）
 *   <root>/manifest.json  -> 当前已提交版本元数据
 *
 * 流程：校验 manifest/哈希 → staging → 健康检查 → drain 回调 → 原子切换 current/previous →
 * 新版本 healthcheck 失败自动回滚 previous。
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { resolvePyappHome } from '@openliri/infra/environment';
import { configManager } from '@openliri/infra/config';

const execFileAsync = promisify(execFile);

export interface VersionManifest {
  schemaVersion?: number;
  buildId: string;
  version: string;
  commit: string;
  sha256: string;
  minSchema?: number;
  signature?: string;
}

export interface VersionPointer {
  buildId: string;
  version: string;
  commit: string;
  activatedAt: string;
}

export interface SupervisorState {
  root: string;
  current: VersionPointer | null;
  previous: VersionPointer | null;
  versions: string[];
}

export interface VersionedUpdateOptions {
  root?: string;
  sidecarName?: string;
  healthcheckArgs?: string[];
  healthcheckTimeoutMs?: number;
  /** 可选签名校验器（生产应注入真实公钥校验；缺省仅校验 sha256/字段） */
  verifySignature?: (
    manifest: VersionManifest,
    packagePath: string
  ) => Promise<boolean> | boolean;
  /** 可选 drain 钩子：等待活跃会话/流排空，返回 false 表示拒绝切换 */
  drain?: () => Promise<boolean> | boolean;
}

export function resolveUpdateRoot(root?: string): string {
  return root ? resolve(root) : join(resolvePyappHome(), 'updater');
}

export function validateVersionManifest(raw: unknown): {
  ok: boolean;
  errors: string[];
  manifest?: VersionManifest;
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['manifest 必须是对象'] };
  }
  const m = raw as Record<string, unknown>;
  const required = ['buildId', 'version', 'commit', 'sha256'] as const;
  for (const key of required) {
    if (typeof m[key] !== 'string' || (m[key] as string).trim() === '') {
      errors.push(`${key} 必填且必须是非空字符串`);
    }
  }
  const buildId = typeof m.buildId === 'string' ? m.buildId.trim() : '';
  if (
    buildId &&
    (!/^[A-Za-z0-9._-]+$/.test(buildId) || buildId.includes('..'))
  ) {
    errors.push('buildId 仅允许字母/数字/._- 且不得包含 ..');
  }
  const version = typeof m.version === 'string' ? m.version.trim() : '';
  if (version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
    errors.push('version 必须是 semver');
  }
  const sha = typeof m.sha256 === 'string' ? m.sha256.trim() : '';
  if (sha && !/^[a-fA-F0-9]{64}$/.test(sha)) {
    errors.push('sha256 必须是 64 位十六进制');
  }
  if (
    m.minSchema !== undefined &&
    (typeof m.minSchema !== 'number' || !Number.isFinite(m.minSchema))
  ) {
    errors.push('minSchema 必须是数字');
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    errors: [],
    manifest: {
      schemaVersion: typeof m.schemaVersion === 'number' ? m.schemaVersion : 1,
      buildId,
      version,
      commit: String(m.commit).trim(),
      sha256: sha.toLowerCase(),
      ...(m.minSchema !== undefined
        ? { minSchema: m.minSchema as number }
        : {}),
      ...(typeof m.signature === 'string' ? { signature: m.signature } : {}),
    },
  };
}

async function sha256File(filePath: string): Promise<string> {
  const data = await readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

async function atomicWriteJson(
  filePath: string,
  value: unknown
): Promise<void> {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(value, null, 2), {
    encoding: 'utf-8',
    mode: 0o600,
  });
  await rename(tmp, filePath);
}

async function readPointer(filePath: string): Promise<VersionPointer | null> {
  try {
    const parsed = JSON.parse(
      await readFile(filePath, 'utf-8')
    ) as VersionPointer;
    if (parsed && typeof parsed.buildId === 'string' && parsed.buildId.trim()) {
      return parsed;
    }
  } catch {
    // missing/corrupt pointer => null
  }
  return null;
}

export async function getSupervisorState(
  root?: string
): Promise<SupervisorState> {
  const updateRoot = resolveUpdateRoot(root);
  const [current, previous] = await Promise.all([
    readPointer(join(updateRoot, 'current.json')),
    readPointer(join(updateRoot, 'previous.json')),
  ]);
  let versions: string[] = [];
  try {
    versions = (
      await readdir(join(updateRoot, 'versions'), { withFileTypes: true })
    )
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    versions = [];
  }
  return { root: updateRoot, current, previous, versions };
}

export interface StageResult {
  buildId: string;
  versionDir: string;
  manifest: VersionManifest;
}

/** 校验并 staging 新版本包（packagePath 为已下载/解压的包目录或 sidecar 文件） */
async function stageVersion(
  packagePath: string,
  manifestInput: unknown,
  options: VersionedUpdateOptions
): Promise<StageResult> {
  const validation = validateVersionManifest(manifestInput);
  if (!validation.ok || !validation.manifest) {
    throw new Error(`manifest 校验失败: ${validation.errors.join('；')}`);
  }
  const manifest = validation.manifest;
  const root = resolveUpdateRoot(options.root);
  const sidecarName = options.sidecarName ?? 'liri_terminal';
  const sidecarSource = resolve(packagePath);
  const info = await stat(sidecarSource).catch(() => null);
  if (!info) throw new Error(`更新包不存在: ${sidecarSource}`);
  const expectedSha = manifest.sha256;
  const actualSha = await sha256File(sidecarSource);
  if (actualSha !== expectedSha) {
    throw new Error(
      `更新包 sha256 校验失败: expected=${expectedSha} actual=${actualSha}`
    );
  }
  if (options.verifySignature) {
    const signatureOk = await options.verifySignature(manifest, sidecarSource);
    if (!signatureOk) throw new Error('更新包签名校验失败');
  }
  const versionsDir = join(root, 'versions');
  const versionDir = join(versionsDir, manifest.buildId);
  const stagingDir = join(root, 'staging', `${manifest.buildId}-${Date.now()}`);
  await mkdir(stagingDir, { recursive: true });
  const stagedFile = join(stagingDir, basename(sidecarName));
  await copyFile(sidecarSource, stagedFile);
  await writeFile(
    join(stagingDir, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf-8'
  );
  await mkdir(versionsDir, { recursive: true });
  await rm(versionDir, { recursive: true, force: true });
  await rename(stagingDir, versionDir);
  return { buildId: manifest.buildId, versionDir, manifest };
}

/** 运行版本健康检查（隔离端口/独立数据目录由调用方通过 args 传入） */
export async function runVersionHealthcheck(
  versionDir: string,
  options: VersionedUpdateOptions = {}
): Promise<{ ok: boolean; output: string }> {
  const sidecarName = options.sidecarName ?? 'liri_terminal';
  const candidate = join(versionDir, basename(sidecarName));
  const timeout = options.healthcheckTimeoutMs ?? 30_000;
  try {
    const { stdout, stderr } = await execFileAsync(
      candidate,
      options.healthcheckArgs ?? ['healthcheck'],
      {
        timeout,
        windowsHide: true,
        env: { ...configManager.envSnapshot(), LIRI_UPDATER_HEALTHCHECK: '1' },
      }
    );
    return { ok: true, output: `${stdout ?? ''}${stderr ?? ''}` };
  } catch (err) {
    return {
      ok: false,
      output: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ApplyUpdateResult {
  applied: boolean;
  rolledBack: boolean;
  current: VersionPointer | null;
  previous: VersionPointer | null;
  error?: string;
}

/** 完整切换：校验/staging → healthcheck → drain → 切换 current/previous → 复检（失败回滚） */
export async function applyVersionedUpdate(
  packagePath: string,
  manifestInput: unknown,
  options: VersionedUpdateOptions = {}
): Promise<ApplyUpdateResult> {
  const root = resolveUpdateRoot(options.root);
  const before = await getSupervisorState(root);
  try {
    const staged = await stageVersion(packagePath, manifestInput, options);
    const preHealth = await runVersionHealthcheck(staged.versionDir, options);
    if (!preHealth.ok) {
      await rm(staged.versionDir, { recursive: true, force: true });
      return {
        applied: false,
        rolledBack: false,
        current: before.current,
        previous: before.previous,
        error: `新版本预检 healthcheck 失败: ${preHealth.output}`,
      };
    }
    if (options.drain) {
      const drained = await options.drain();
      if (!drained) {
        await rm(staged.versionDir, { recursive: true, force: true });
        return {
          applied: false,
          rolledBack: false,
          current: before.current,
          previous: before.previous,
          error: '活跃会话未排空/用户拒绝切换，已取消本次更新',
        };
      }
    }
    const now = new Date().toISOString();
    const next: VersionPointer = {
      buildId: staged.manifest.buildId,
      version: staged.manifest.version,
      commit: staged.manifest.commit,
      activatedAt: now,
    };
    await mkdir(root, { recursive: true });
    if (before.current) {
      await atomicWriteJson(join(root, 'previous.json'), before.current);
    }
    await atomicWriteJson(join(root, 'current.json'), next);
    await atomicWriteJson(join(root, 'manifest.json'), staged.manifest);
    const postHealth = await runVersionHealthcheck(staged.versionDir, options);
    if (!postHealth.ok) {
      // 回滚到 previous
      if (before.current) {
        await atomicWriteJson(join(root, 'current.json'), before.current);
      } else {
        await rm(join(root, 'current.json'), { force: true });
      }
      const restored = before.current ?? null;
      await atomicWriteJson(
        join(root, 'previous.json'),
        before.previous ?? {
          buildId: staged.manifest.buildId,
          version: staged.manifest.version,
          commit: staged.manifest.commit,
          activatedAt: now,
        }
      );
      return {
        applied: false,
        rolledBack: true,
        current: restored,
        previous: before.previous,
        error: `新版本启动后 healthcheck 失败，已回滚: ${postHealth.output}`,
      };
    }
    return {
      applied: true,
      rolledBack: false,
      current: next,
      previous: before.current ?? before.previous,
    };
  } catch (err) {
    return {
      applied: false,
      rolledBack: false,
      current: before.current,
      previous: before.previous,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 显式回滚当前版本到 previous */
export async function rollbackVersionedUpdate(
  root?: string
): Promise<VersionPointer | null> {
  const updateRoot = resolveUpdateRoot(root);
  const current = await readPointer(join(updateRoot, 'current.json'));
  const previous = await readPointer(join(updateRoot, 'previous.json'));
  if (!previous) return null;
  await atomicWriteJson(join(updateRoot, 'current.json'), previous);
  if (current)
    await atomicWriteJson(join(updateRoot, 'previous.json'), current);
  return previous;
}

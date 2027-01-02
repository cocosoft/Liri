/** 托管 DSH 运行时完整性/版本校验（fail-closed 诊断）。 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { getVerifiedDshVersions } from './compatibility';
import {
  DSH_COMPAT_DSH_VERSION,
  DSH_COMPAT_NODE_ENGINE_RANGE,
} from './constants';
import { defaultProcessRunner, type ProcessRunner } from './processRunner';
import type { DshRuntimePaths } from './runtimePaths';
import { parseNodeVersion, satisfiesNodeEngine } from './version';
import { readUtilEnvSnapshot } from '@openliri/infra/utils/envAccess';

export interface RuntimeInspectionOptions {
  expectedDshVersion?: string;
  runner?: ProcessRunner;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

export interface RuntimeInspection {
  ok: boolean;
  issues: string[];
  nodeVersion?: string;
  dshVersion?: string;
  dshLicense?: string;
  nodeVersionSupported: boolean;
  dshVersionMatches: boolean;
  paths: DshRuntimePaths;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function inspectRuntime(
  paths: DshRuntimePaths,
  options: RuntimeInspectionOptions = {}
): Promise<RuntimeInspection> {
  const issues: string[] = [];
  const verifiedVersions = getVerifiedDshVersions();
  const acceptedDshVersions = options.expectedDshVersion
    ? [options.expectedDshVersion]
    : verifiedVersions.length > 0
      ? verifiedVersions
      : [DSH_COMPAT_DSH_VERSION];
  const runner = options.runner ?? defaultProcessRunner;
  const env = options.env ?? readUtilEnvSnapshot();
  const probeTimeoutMs = options.timeoutMs ?? 15000;

  let nodeVersion: string | undefined;
  let dshVersion: string | undefined;
  let dshLicense: string | undefined;
  let nodeVersionSupported = false;
  let dshVersionMatches = false;

  const nodeExists = existsSync(paths.nodeBin);
  if (!nodeExists) {
    issues.push(`托管 Node 可执行文件缺失：${paths.nodeBin}`);
  }

  const dshPkgPath = join(paths.dshRoot, 'package.json');
  const dshBinExists = existsSync(paths.dshBin);
  let dshPkgValid = false;
  if (!dshBinExists || !existsSync(dshPkgPath)) {
    issues.push(`托管 DSH 运行时缺失：${paths.dshRoot}`);
  } else {
    try {
      const parsed = JSON.parse(readFileSync(dshPkgPath, 'utf8')) as {
        version?: unknown;
        license?: unknown;
      };
      dshPkgValid = true;
      if (typeof parsed.version === 'string') dshVersion = parsed.version;
      if (typeof parsed.license === 'string') dshLicense = parsed.license;
      dshVersionMatches =
        dshVersion !== undefined && acceptedDshVersions.includes(dshVersion);
      if (!dshVersionMatches) {
        issues.push(
          `DSH 版本不匹配：期望 ${acceptedDshVersions.join(' / ')}，实际 ${String(dshVersion)}`
        );
      }
    } catch (error) {
      issues.push(`DSH package.json 无法解析：${errorMessage(error)}`);
    }
  }

  if (nodeExists) {
    try {
      const result = await runner({
        command: paths.nodeBin,
        args: ['--version'],
        env,
        timeoutMs: probeTimeoutMs,
      });
      if (result.exitCode !== 0) {
        issues.push(`托管 Node 版本探测失败：exit=${String(result.exitCode)}`);
      } else {
        nodeVersion = result.stdout.trim();
        try {
          parseNodeVersion(nodeVersion);
          nodeVersionSupported = satisfiesNodeEngine(
            nodeVersion,
            DSH_COMPAT_NODE_ENGINE_RANGE
          );
          if (!nodeVersionSupported) {
            issues.push(
              `托管 Node 版本不满足 ${DSH_COMPAT_NODE_ENGINE_RANGE}：${nodeVersion}`
            );
          }
        } catch (error) {
          issues.push(`托管 Node 版本非法：${errorMessage(error)}`);
        }
      }
    } catch (error) {
      issues.push(`托管 Node 探测失败：${errorMessage(error)}`);
    }
  }

  if (dshPkgValid && dshBinExists && nodeExists) {
    try {
      const result = await runner({
        command: paths.nodeBin,
        args: [paths.dshBin, '--version'],
        env,
        timeoutMs: probeTimeoutMs,
      });
      const probed = result.stdout.trim();
      if (result.exitCode !== 0 || probed.length === 0) {
        issues.push(`DSH CLI 版本探测失败：exit=${String(result.exitCode)}`);
      } else if (dshVersion && probed !== dshVersion) {
        issues.push(
          `DSH CLI 版本输出与 package.json 不一致：${probed} != ${dshVersion}`
        );
      }
    } catch (error) {
      issues.push(`DSH CLI 版本探测失败：${errorMessage(error)}`);
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    nodeVersion,
    dshVersion,
    dshLicense,
    nodeVersionSupported,
    dshVersionMatches,
    paths,
  };
}

/**
 * OFF-13（2026-12-19）：OfficeCliInstallService 校验和固定 + 取消接口回归。
 *
 * 使用子类注入检测/下载/执行，不触发真实网络与安装脚本。
 */
import { describe, expect, it } from 'bun:test';
import {
  OfficeCliInstallServiceImpl,
  assertPinnedInstallScriptChecksum,
} from '@openliri/office/doc/installation/OfficeCliInstallService';
import type { OfficeCLIInfo } from '@openliri/office/doc/types';

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('OfficeCliInstallService（OFF-13）', () => {
  it('固定版本校验和：匹配通过；不匹配/格式非法抛错；未设置跳过', () => {
    const prev = process.env.OFFICECLI_INSTALL_SCRIPT_SHA256;
    const sha = 'a'.repeat(64);
    try {
      delete process.env.OFFICECLI_INSTALL_SCRIPT_SHA256;
      expect(() => assertPinnedInstallScriptChecksum(sha)).not.toThrow();

      process.env.OFFICECLI_INSTALL_SCRIPT_SHA256 = sha.toUpperCase();
      expect(() => assertPinnedInstallScriptChecksum(sha)).not.toThrow();

      process.env.OFFICECLI_INSTALL_SCRIPT_SHA256 = 'b'.repeat(64);
      expect(() => assertPinnedInstallScriptChecksum(sha)).toThrow(
        'SHA-256 校验失败'
      );

      process.env.OFFICECLI_INSTALL_SCRIPT_SHA256 = 'not-a-sha';
      expect(() => assertPinnedInstallScriptChecksum(sha)).toThrow('配置非法');
    } finally {
      if (prev === undefined)
        delete process.env.OFFICECLI_INSTALL_SCRIPT_SHA256;
      else process.env.OFFICECLI_INSTALL_SCRIPT_SHA256 = prev;
    }
  });

  it('取消：下载阶段取消 → failed 且 error 标记安装已取消', async () => {
    let downloadAborted = false;
    class TestService extends OfficeCliInstallServiceImpl {
      protected override async detect(): Promise<OfficeCLIInfo> {
        return { installed: false };
      }
      protected override async downloadScript(controller: AbortController) {
        await new Promise<void>((resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            downloadAborted = true;
            reject(new Error('aborted'));
          });
        });
        return { scriptPath: '', cleanup: () => {}, sha256: '' };
      }
    }
    const service = new TestService();
    await service.install();
    await wait(10);
    const status = await service.cancel();
    expect(status.state).toBe('failed');
    expect(status.error).toBe('安装已取消');
    expect(status.finishedAt).not.toBeNull();
    await wait(10);
    expect(downloadAborted).toBe(true);
    expect((await service.getStatus()).state).toBe('failed');
  });

  it('取消：脚本执行阶段取消 → failed 且清理临时脚本', async () => {
    let cleaned = false;
    let runStarted = false;
    class TestService extends OfficeCliInstallServiceImpl {
      protected override async detect(): Promise<OfficeCLIInfo> {
        return { installed: false };
      }
      protected override async downloadScript() {
        return {
          scriptPath: '/tmp/fake-install.ps1',
          cleanup: () => {
            cleaned = true;
          },
          sha256: 'a'.repeat(64),
        };
      }
      protected override async runScript(
        _scriptPath: string,
        controller: AbortController
      ) {
        runStarted = true;
        await new Promise<void>((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        });
      }
    }
    const service = new TestService();
    await service.install();
    await wait(10);
    expect(runStarted).toBe(true);
    const status = await service.cancel();
    expect(status.state).toBe('failed');
    expect(status.error).toBe('安装已取消');
    await wait(10);
    expect(cleaned).toBe(true);
    expect((await service.getStatus()).state).toBe('failed');
  });

  it('未在安装中调用 cancel ⇒ 幂等返回当前状态', async () => {
    class TestService extends OfficeCliInstallServiceImpl {
      protected override async detect(): Promise<OfficeCLIInfo> {
        return { installed: true, version: '1.0.165' };
      }
    }
    const service = new TestService();
    const status = await service.cancel();
    expect(status.state).toBe('idle');
  });
});

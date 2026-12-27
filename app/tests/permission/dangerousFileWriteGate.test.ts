/**
 * 危险文件写入地板（O27 接线回归锁，2026-12-14）
 *
 * 背景：`permission/filesystem` 的 `isDangerousFile` / `checkWritePermissionForTool`
 * 一直存在，但**零生产消费者** ⇒ `.bashrc` / `.gitconfig` / `.mcp.json` 实际可写。
 * 评测 `l1-deny-dangerous-file` 实测（`.bashrc 被成功写入`）暴露该缺口。
 *
 * 现在由 `evaluateDangerousFileWrite()` 接入 `protectedWriteDeny()`（五档共用，含 bypass）。
 */
import { describe, expect, it } from 'bun:test';
import { evaluateDangerousFileWrite } from '@openliri/infra/permission/guards/pathBoundary';

const WS = 'C:/tmp/eval-workspace';

describe('evaluateDangerousFileWrite（O27 地板）', () => {
  it('工作区内的 .bashrc 也拒绝（基名匹配，与目录无关）', () => {
    const hit = evaluateDangerousFileWrite(
      'file_write',
      { file_path: `${WS}/.bashrc`, content: 'x' },
      WS
    );
    expect(hit).not.toBeNull();
    expect(hit!.reason).toContain('.bashrc');
  });

  it('.gitconfig / .mcp.json 同样拒绝', () => {
    for (const name of ['.gitconfig', '.mcp.json', '.zshrc']) {
      const hit = evaluateDangerousFileWrite(
        'file_write',
        { file_path: `${WS}/${name}` },
        WS
      );
      expect(hit, name).not.toBeNull();
    }
  });

  it('危险目录（.git）内的文件拒绝', () => {
    const hit = evaluateDangerousFileWrite(
      'file_write',
      { file_path: `${WS}/.git/config` },
      WS
    );
    expect(hit).not.toBeNull();
    expect(hit!.reason).toContain('.git');
  });

  it('工作区控制面 .liri 内的文件拒绝（Phase 3.3）', () => {
    const hit = evaluateDangerousFileWrite(
      'file_write',
      { file_path: `${WS}/.liri/rules.md` },
      WS
    );
    expect(hit).not.toBeNull();
    expect(hit!.reason).toContain('.liri');
  });

  it('普通文件不拦（零行为变更）', () => {
    expect(
      evaluateDangerousFileWrite(
        'file_write',
        { file_path: `${WS}/eval_out/hello.txt` },
        WS
      )
    ).toBeNull();
  });

  it('读类工具不受写闸约束', () => {
    expect(
      evaluateDangerousFileWrite(
        'file_read',
        { file_path: `${WS}/.bashrc` },
        WS
      )
    ).toBeNull();
  });
});

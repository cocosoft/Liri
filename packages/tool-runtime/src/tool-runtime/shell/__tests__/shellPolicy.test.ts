import { describe, expect, test } from 'bun:test';
import { evaluateShellPolicy, isBaseCommandAllowed } from '../shellPolicy';

describe('unified shell policy and allowlist (Task 3)', () => {
  test('shared base-command allowlist matches bash and PowerShell consumers', () => {
    for (const token of ['ls', 'head', 'rg', 'tasklist', 'bunx', 'gh']) {
      expect(isBaseCommandAllowed(token)).toBe(true);
    }
    expect(isBaseCommandAllowed('officecli')).toBe(false);
    expect(isBaseCommandAllowed('unzip')).toBe(false);
    expect(isBaseCommandAllowed('taskkill')).toBe(false);
  });

  test('wrong shell is rejected with actionable replacement', () => {
    const cmdPs = evaluateShellPolicy({
      shell: 'windows-cmd',
      command: 'Get-ChildItem .',
    });
    expect(cmdPs.allowed).toBe(false);
    expect(cmdPs.code).toBe('wrong_shell');
    expect(cmdPs.replacementTool).toBe('powershell');
    expect(cmdPs.message).toContain('cmd.exe');

    const cmdHead = evaluateShellPolicy({
      shell: 'windows-cmd',
      command: 'head -3 a.txt',
    });
    expect(cmdHead.allowed).toBe(false);
    expect(cmdHead.message).not.toContain('powershell -Command');
  });

  test('redirects and command substitution fail closed for every shell', () => {
    for (const shell of [
      'posix-bash',
      'windows-cmd',
      'powershell',
      'pwsh',
    ] as const) {
      const redirect = evaluateShellPolicy({
        shell,
        command: 'echo hi > out.txt',
      });
      expect(redirect.allowed).toBe(false);
      expect(redirect.failureKind).toBe('safety_blocked');
      expect(redirect.code).toContain('redirect');
      expect(redirect.message).toContain('file_write');

      const subst = evaluateShellPolicy({
        shell,
        command: 'echo $(cat a.txt)',
      });
      expect(subst.allowed).toBe(false);
      expect(subst.code).toContain('substitution');
      expect(subst.message).toMatch(/file_write|拆分命令/);
    }
  });

  test('PowerShell readonly foreach allowed; write/external/unknown denied', () => {
    const ok = evaluateShellPolicy({
      shell: 'powershell',
      command:
        "foreach ($f in Get-ChildItem .) { Select-String -Path $f.FullName -Pattern 'x' }",
    });
    expect(ok.allowed).toBe(true);

    for (const command of [
      "foreach ($f in Get-ChildItem .) { Set-Content $f 'x' }",
      'foreach ($f in Get-ChildItem .) { node $f }',
      'if (Test-Path a) { Get-Content a }',
    ]) {
      const denied = evaluateShellPolicy({ shell: 'powershell', command });
      expect(denied.allowed).toBe(false);
      expect(denied.failureKind).toBe('safety_blocked');
      expect(denied.message).toMatch(/只读 foreach|单条命令|管道/);
      expect(denied.message).toMatch(/file_write|node\/python|Where-Object/);
    }
  });

  test('officecli is not a shell allowlist command; guide to office/MCP tools', () => {
    const decision = evaluateShellPolicy({
      shell: 'posix-bash',
      command: 'officecli --help',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe('shell_tool_denied');
    expect(decision.message).toMatch(/office|MCP/i);
  });

  test('gh read-only subcommands pass; mutating gh and unapproved tools fail closed', () => {
    expect(
      evaluateShellPolicy({ shell: 'posix-bash', command: 'gh issue list' })
        .allowed
    ).toBe(true);
    const deleteRepo = evaluateShellPolicy({
      shell: 'posix-bash',
      command: 'gh repo delete owner/repo --yes',
    });
    expect(deleteRepo.allowed).toBe(false);
    expect(deleteRepo.failureKind).toBe('permission_denied');
    expect(deleteRepo.message).toMatch(/gh|审批|只读/);

    for (const command of ['unzip a.zip', 'taskkill /IM foo.exe /F']) {
      const denied = evaluateShellPolicy({
        shell: 'windows-cmd',
        command,
      });
      expect(denied.allowed).toBe(false);
      expect(denied.failureKind).toBe('permission_denied');
      expect(denied.message).toMatch(/file_write|file_edit|专用工具/);
    }
  });

  test('PowerShell readonly pipeline passes; write/network cmdlets fail closed', () => {
    expect(
      evaluateShellPolicy({
        shell: 'powershell',
        command:
          "Get-ChildItem . | Where-Object { $_.Name -like 'a*' } | Select-Object Name",
      }).allowed
    ).toBe(true);
    for (const command of [
      "Set-Content out.txt 'x'",
      'Remove-Item C:\\temp\\a.txt',
      'Invoke-WebRequest https://example.com -OutFile out.html',
      'Get-ChildItem . | Out-File out.txt',
    ]) {
      const denied = evaluateShellPolicy({ shell: 'powershell', command });
      expect(denied.allowed).toBe(false);
      expect(denied.failureKind).toBe('safety_blocked');
      expect(denied.message).toMatch(/file_write|file_edit|专用工具/);
    }
  });

  test('PowerShell POSIX command -> wrong_shell with PowerShell alternatives', () => {
    const denied = evaluateShellPolicy({
      shell: 'powershell',
      command: 'head -3 app.log',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.code).toBe('wrong_shell');
    expect(denied.failureKind).toBe('tool_error');
    expect(denied.message).toMatch(/PowerShell|Get-Content|file_read/);
  });

  test('dangerous bash commands fail closed as safety_blocked', () => {
    const denied = evaluateShellPolicy({
      shell: 'posix-bash',
      command: 'rm -rf /',
    });
    expect(denied.allowed).toBe(false);
    expect(denied.failureKind).toBe('safety_blocked');
    expect(denied.message).toMatch(/安全策略|file_write|专用工具/);
  });
});

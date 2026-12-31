import { describe, expect, test } from 'bun:test';
import { explainPowerShellNotAllowed } from '@openliri/tool-runtime/PowerShellTool/PowerShellTool';

describe('#2773 PowerShell network command rejection hints', () => {
  const commands = [
    "Invoke-RestMethod -Uri 'https://api.github.com/orgs/openliri/repos'",
    "Invoke-WebRequest -Uri 'https://api.github.com/orgs/openliri/repos'",
    "irm 'https://api.github.com/orgs/openliri/repos'",
    "iwr 'https://api.github.com/orgs/openliri/repos'",
    "curl 'https://api.github.com/orgs/openliri/repos'",
    "wget 'https://api.github.com/orgs/openliri/repos'",
  ];

  for (const command of commands) {
    test(`rejects without loosening allowlist: ${command.split(' ')[0]}`, () => {
      const why = explainPowerShellNotAllowed(command);
      expect(why).not.toBeNull();
      expect(why!.reason).toContain('web_fetch');
      expect(why!.reason).toContain('http_probe');
      expect(why!.reason).toContain('saveToFile');
    });
  }

  test('foreach containing Invoke-RestMethod also points to web_fetch/http_probe', () => {
    const why = explainPowerShellNotAllowed(
      "foreach ($r in @('a','b')) { Invoke-RestMethod -Uri \"https://api.github.com/repos/openliri/$r/actions/runs\" }"
    );
    expect(why).not.toBeNull();
    expect(why!.reason).toContain('控制流「foreach」');
    expect(why!.reason).toContain('web_fetch');
    expect(why!.reason).toContain('http_probe');
  });

  test('unrelated whitelist miss does not get network hint', () => {
    const why = explainPowerShellNotAllowed('Invoke-Mystery -X 1');
    expect(why).not.toBeNull();
    expect(why!.reason).not.toContain('web_fetch');
  });
});

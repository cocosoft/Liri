/** #1938/#1939：git 上下文失败不得伪装 clean/main。 */
import { describe, expect, it } from 'bun:test';
import { SystemContextService } from '../../src/context/services/SystemContextService';
import { GitContextService } from '../../src/context/GitContextService';

describe('#1938/#1939 git context 失败语义', () => {
  it('SystemContextService.formatGitStatus 失败字段不显示 (clean)', () => {
    const service = SystemContextService.getInstance();
    const text = service.formatGitStatus({
      branch: null,
      mainBranch: null,
      status: null,
      recentCommits: null,
      truncated: false,
    });
    expect(text).toContain('git status failed');
    expect(text).toContain('git log failed');
    expect(text).not.toContain('(clean)');
    expect(text).not.toContain(
      'Main branch (you will usually use this for PRs): main'
    );
  });

  it('GitContextService 失败字段不显示 (clean)/main', () => {
    const service = GitContextService.getInstance();
    const text = service.formatAsSystemPrompt({
      branch: null,
      mainBranch: null,
      status: null,
      recentCommits: null,
      userName: null,
    });
    expect(text).toContain('git status failed');
    expect(text).toContain('git log failed');
    expect(text).not.toContain('(clean)');
  });
});

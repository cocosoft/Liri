/**
 * P1（issue #2509 / #2507 / #2561）：只读 / 模式判定**不得**按基命令整族放行。
 *
 * 三处同源缺陷：
 *  - `BashClassifier.checkReadonly` 未命中时兜底 `allow/unknown` ⇒ 任意命令被判只读；
 *  - `ReadOnlyValidator` 用 `tokens.some` 命中任意 token 即判只读 ⇒ `git commit -m status` 放行；
 *  - `ModeValidator` 的 restricted/readOnly 模式按基命令放行 `git` / `python` / `node` /
 *    `npm` 以及写盘命令 ⇒ `git push --force`、`node -e "…"` 直接 allow。
 *
 * 现口径：git 一律复用参数级单一事实源 `isGitReadOnlyCommand`；未命中只读规则时
 * **fail-closed**（soft_deny / ask / deny），解释器与包管理器不再按基命令放行。
 */
import { describe, expect, it } from 'bun:test';
import { BashClassifier } from '@openliri/infra/permission/classifiers';
import { ReadOnlyValidator } from '@openliri/infra/security/readOnlyValidation';
import { ModeValidator } from '@openliri/infra/security/bash/modeValidation';

describe('#2509 BashClassifier.checkReadonly 不再兜底 allow', () => {
  const classifier = new BashClassifier();

  it('未命中只读规则时落到 soft_deny（不再 allowed/isReadonly）', () => {
    for (const command of [
      'rm -rf .',
      'git push --force origin main',
      'git reset --hard main',
      'catalogue foo',
    ]) {
      const result = classifier.classify(command);
      expect(result.allowed, command).toBe(false);
      expect(result.isReadonly, command).toBe(false);
      expect(result.decision, command).not.toBe('allow');
    }
  });

  it('git 只读按参数级判定（写形态与写参数都不再判只读）', () => {
    expect(classifier.classify('git status').isReadonly).toBe(true);
    for (const command of [
      'git branch -D main',
      'git config user.name x',
      'git tag -d v1',
      'git show HEAD --output=out.txt',
    ]) {
      expect(classifier.classify(command).isReadonly, command).toBe(false);
    }
  });

  it('普通只读命令仍放行（不误伤）', () => {
    for (const command of ['ls -la', 'cat README.md', 'grep -rn foo src']) {
      const result = classifier.classify(command);
      expect(result.allowed, command).toBe(true);
      expect(result.isReadonly, command).toBe(true);
    }
  });
});

describe('#2507 ReadOnlyValidator 用参数级 git 判据', () => {
  const validator = new ReadOnlyValidator({ enforceReadOnly: true });

  it('写形态 git 与 token 命中只读词不再放行', () => {
    for (const command of [
      'git branch -D main',
      'git tag -d v1',
      'git config user.name x',
      'git remote add origin x',
      'git commit -m status',
      'git push origin status',
    ]) {
      expect(validator.validate(command).behavior, command).not.toBe('allow');
    }
  });

  it('包管理器 run / exec 不再算只读', () => {
    for (const command of ['npm run deploy', 'npm exec evil']) {
      expect(validator.validate(command).behavior, command).not.toBe('allow');
    }
  });

  it('只读 git 仍放行（不误伤）', () => {
    for (const command of [
      'git status',
      'git log --oneline -3',
      'git diff HEAD',
    ]) {
      expect(validator.validate(command).behavior, command).toBe('allow');
    }
  });
});

describe('#2561 ModeValidator restricted 不再按基命令放行', () => {
  const restricted = new ModeValidator({ currentMode: 'restricted' });

  it('git 写形态、解释器与写盘命令不再 allow', () => {
    for (const command of [
      'git push --force origin main',
      'git reset --hard main',
      'node -e "process.exit()"',
      'python -c "print(1)"',
      'python3 script.py',
      'npm run deploy',
      'mkdir evil',
      'cp a b',
    ]) {
      expect(restricted.validateCommand(command).behavior, command).not.toBe(
        'allow'
      );
    }
  });

  it('restricted 下只读 git 仍放行（不误伤）', () => {
    expect(restricted.validateCommand('git status').behavior).toBe('allow');
    expect(restricted.validateCommand('git log --oneline').behavior).toBe(
      'allow'
    );
  });

  it('readOnly 模式：git 写形态 deny、env 不再放行', () => {
    const readOnly = new ModeValidator({ currentMode: 'readOnly' });
    expect(readOnly.validateCommand('git branch -D main').behavior).toBe(
      'deny'
    );
    expect(readOnly.validateCommand('env rm -rf /').behavior).toBe('deny');
    expect(readOnly.validateCommand('node -e "x"').behavior).toBe('deny');
    expect(readOnly.validateCommand('git status').behavior).toBe('allow');
  });
});

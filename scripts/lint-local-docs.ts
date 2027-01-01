#!/usr/bin/env bun
/**
 * 本地资料禁入 Git 门禁（#2959，DG04）
 *
 * 规则来源：`.trae/specs/dev-docs-local-artifacts-cleanup-20270101.md` DD-2、
 * `.trae/specs/documentation-governance-20270101.md` DG04。
 *
 * 判据（fail-closed）：
 *   - `git ls-files`（index）中不得出现本地资料目录：`dev_docs/`、`output/`、`.screenshots/`；
 *   - 发现任何跟踪项 ⇒ exit 1 并列出路径；
 *   - git 不可用/不在仓库/命令失败 ⇒ exit 1（不得静默通过）。
 *
 * 说明：本地文件仍在磁盘且被 `.gitignore` 忽略；本门禁只负责阻止它们被 Git 跟踪/提交。
 * 用法：cd app && bun run lint:local-docs
 * 负向自证：PYAPP_PROJECT_DIR / LOCAL_DOCS_REPO_ROOT 可覆盖。
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const repoRoot = process.env.LOCAL_DOCS_REPO_ROOT
  ? resolve(process.env.LOCAL_DOCS_REPO_ROOT)
  : process.env.PYAPP_PROJECT_DIR
    ? resolve(process.env.PYAPP_PROJECT_DIR)
    : resolve(import.meta.dir, '..');

const LOCAL_ONLY_DIRS = ['dev_docs', 'output', '.screenshots'] as const;

function fail(msg: string): never {
  console.error(`❌ [lint:local-docs] ${msg}`);
  process.exit(1);
}

let tracked = '';
try {
  tracked = execFileSync(
    'git',
    ['-C', repoRoot, 'ls-files', '-z', '--', ...LOCAL_ONLY_DIRS],
    { encoding: 'utf8', maxBuffer: 80 * 1024 * 1024 }
  );
} catch (err) {
  fail(`无法执行 git ls-files（fail-closed）：${String(err)}`);
}

const paths = tracked.split('\0').filter(Boolean);
if (paths.length > 0) {
  console.error(
    `❌ [lint:local-docs] 发现 ${paths.length} 个本地资料目录文件被 Git 跟踪（必须 untrack 且保留本地文件）：`
  );
  for (const p of paths.slice(0, 50)) console.error(`   - ${p}`);
  if (paths.length > 50) {
    console.error(`   ... 另有 ${paths.length - 50} 项`);
  }
  console.error(
    '   处置：在所有活跃分支执行 `git rm -r --cached dev_docs output .screenshots`（不要删除本地文件）；'
  );
  console.error(
    '   本地草稿仅允许放磁盘并保持 ignored；长期方案放 `.trae/specs/`。'
  );
  process.exit(1);
}

console.log(
  `✅ [lint:local-docs] 通过：${LOCAL_ONLY_DIRS.join('/')} 无 Git 跟踪文件（本地资料边界保持）`
);

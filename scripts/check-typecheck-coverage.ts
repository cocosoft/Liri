import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

// #2780：脚本以自身位置定位仓库根，避免从 app 子目录调用时解析成 app/app/tsconfig.json
const root = resolve(import.meta.dir, '..');
const appTs = readFileSync(join(root, 'app/tsconfig.json'), 'utf8');
const includeMatch = appTs.match(/"include"\s*:\s*\[([\s\S]*?)\]/u);
const included = new Set(
  [...(includeMatch?.[1] ?? '').matchAll(/packages\/([a-zA-Z0-9_-]+)\//gu)].map(
    (m) => m[1]
  )
);

const offenders: string[] = [];
for (const name of readdirSync(join(root, 'packages'))) {
  const dir = join(root, 'packages', name);
  if (!statSync(dir).isDirectory()) continue;
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) continue;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      scripts?: { typecheck?: string };
    };
    const script = String(pkg.scripts?.typecheck ?? '');
    if (
      script.includes('covered by app/tsconfig.json') &&
      !included.has(name)
    ) {
      offenders.push(name);
    }
  } catch {
    // ignore invalid package json here; other gates cover it
  }
}

if (offenders.length > 0) {
  console.error(
    `typecheck coverage violation: placeholder typecheck but not in app/tsconfig include: ${offenders.join(', ')}`
  );
  process.exit(1);
}
console.log(
  `typecheck coverage ok: ${included.size} included packages, 0 uncovered placeholders`
);

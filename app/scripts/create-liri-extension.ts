#!/usr/bin/env bun
/**
 * W6：liri-extension 脚手架落盘脚本。
 *
 * 用法：`bun run create:extension <target-dir> --id third-party.demo --name Demo [--module-id ext.third-party.demo] [--template iframe|no-code]`
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  buildExtensionScaffold,
  type ExtensionScaffoldTemplate,
} from '@openliri/workbench-pack';

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

function main(): void {
  const args = process.argv.slice(2);
  const target = args.find((arg) => !arg.startsWith('--')) ?? '';
  if (!target || args.includes('--help') || args.includes('-h')) {
    console.error(
      'Usage: create-liri-extension <target-dir> --id <id> --name <name> [--module-id <id>] [--template iframe|no-code]'
    );
    process.exit(target ? 0 : 1);
  }
  const id = flag(args, '--id') ?? 'third-party.demo';
  const name = flag(args, '--name') ?? 'Demo Extension';
  const moduleId = flag(args, '--module-id') ?? `ext.${id}`;
  const template = (flag(args, '--template') ??
    'iframe') as ExtensionScaffoldTemplate;
  try {
    const files = buildExtensionScaffold({
      id,
      name,
      moduleId,
      template,
    });
    const root = resolve(target);
    for (const [relativePath, content] of Object.entries(files)) {
      const fullPath = join(root, relativePath);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, 'utf8');
    }

    console.log(`Created ${Object.keys(files).length} file(s) in ${root}`);
    process.exit(0);
  } catch (error) {
    console.error(
      `Failed to create extension: ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  }
}

main();

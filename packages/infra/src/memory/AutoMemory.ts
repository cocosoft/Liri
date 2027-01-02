import * as fs from 'fs';
import * as path from 'path';
import { resolveMemoryDir } from '@openliri/infra/environment';
import { getRuntimeConfig } from '@openliri/infra/config';

export function getAutoMemPath(): string {
  return path.join(resolveMemoryDir(), 'MEMORY.md');
}

export function isAutoMemoryEnabled(): boolean {
  if (getRuntimeConfig<string>('memory.disableAuto') === 'true') return false;
  return fs.existsSync(getAutoMemPath());
}

export function hasAutoMemPathOverride(): boolean {
  return !!getRuntimeConfig<string>('memory.autoPath');
}

export function getAutoMemPathOverride(): string | null {
  return getRuntimeConfig<string>('memory.autoPath') || null;
}

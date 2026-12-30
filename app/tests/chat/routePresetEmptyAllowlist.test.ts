/**
 * filterToolSchemasByRoutePreset 显式空白名单 fail-closed 回归（issue #2271）。
 */
import { describe, expect, it } from 'bun:test';
import {
  ROUTE_TASK_PRESETS,
  filterToolSchemasByRoutePreset,
} from '../../../shared/utils/routeTaskPreset';

describe('route preset 空白名单（issue #2271）', () => {
  it('toolAllowlist=[] 返回空集，undefined 保持原样', () => {
    const schemas = [{ name: 'file_read' }, { name: 'shell' }];
    const empty = {
      ...ROUTE_TASK_PRESETS.research,
      toolAllowlist: [] as string[],
    };
    expect(filterToolSchemasByRoutePreset(schemas, empty)).toEqual([]);
    const unrestricted = {
      ...ROUTE_TASK_PRESETS.research,
      toolAllowlist: undefined,
    };
    expect(filterToolSchemasByRoutePreset(schemas, unrestricted)).toEqual(
      schemas
    );
  });
});

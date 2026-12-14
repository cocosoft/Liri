/**
 * A6-0：SDK 复合能力契约（office 分类）测试
 */
import { describe, expect, it } from 'bun:test';
import {
  PLUGIN_CATEGORIES,
  getCategoryMeta,
  listCategories,
  validateCategory,
} from '@modules/plugin-sdk';
import {
  PLUGIN_CATEGORIES as HOST_PLUGIN_CATEGORIES,
  getPluginCategory,
} from '@openliri/plugins/categories/PluginCategories';

describe('A6-0 office 复合能力分类', () => {
  it('SDK：office 分类可校验且标记 composite', () => {
    expect(validateCategory('office')).toBe(true);
    const meta = getCategoryMeta('office');
    expect(meta.capability).toBe('office');
    expect(meta.composite).toBe(true);
    expect(meta.requiredInterfaces).toContain('IOfficePlugin');
    expect(listCategories()).toContain('office');
    expect(Object.keys(PLUGIN_CATEGORIES)).toContain('office');
  });

  it('宿主分类表同步登记 office', () => {
    expect(Object.keys(HOST_PLUGIN_CATEGORIES)).toContain('office');
    const meta = getPluginCategory('office');
    expect(meta.capability).toBe('office');
    expect(meta.requiredInterfaces).toContain('IOfficePlugin');
  });
});

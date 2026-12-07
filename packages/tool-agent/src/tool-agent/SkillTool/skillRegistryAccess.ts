// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 惰性访问全局 skillRegistry（T9'，2026-08-30）
 *
 * skills_list / skill_view / SkillTool 共用：避免顶层 import `@modules/skills`
 * （其依赖面宽，在 bun test 加载 skills 链时触发循环 TDZ）。首次访问触发异步 import，
 * 同步读缓存引用；不可用时返回 null（调用方回退）。
 */

import type { Skill } from '@modules/skills/types';

export type SkillRegistryReader = {
  getAll(opts?: { includeDisabled?: boolean }): Skill[];
  get(name: string, opts?: { includeDisabled?: boolean }): Skill | undefined;
};

let lazySkillRegistry: SkillRegistryReader | null = null;
let registryPromise: Promise<SkillRegistryReader | null> | null = null;

/**
 * 等待 registry 就绪（首次调用会真正等待异步 import 完成）。
 *
 * 2026-12-07（会话取证）：`skill(op="list")` 首次调用拿到空表 —— 同步 getter 在
 * import 完成前返回 null，执行侧直接当成"0 个技能"。异步 execute 必须用本函数。
 */
export function loadSkillRegistry(): Promise<SkillRegistryReader | null> {
  if (lazySkillRegistry) return Promise.resolve(lazySkillRegistry);
  if (!registryPromise) {
    registryPromise = import('@modules/skills')
      .then((m) => {
        lazySkillRegistry = m.skillRegistry as unknown as SkillRegistryReader;
        return lazySkillRegistry;
      })
      .catch(() => null);
  }
  return registryPromise;
}

/** 获取 skillRegistry 惰性引用（可能为 null=尚未就绪/不可用；同步接口用） */
export function getSkillRegistryLazy(): SkillRegistryReader | null {
  if (!lazySkillRegistry) void loadSkillRegistry();
  return lazySkillRegistry;
}

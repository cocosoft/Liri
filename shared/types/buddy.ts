// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 伙伴双端共享契约（2026-12-25，评估报告 P2-06）
 *
 * `client` 与 `packages/buddy` 共同消费的枚举/常量单一事实源，避免手写双份漂移。
 * 纯数据模块：零出向依赖。
 */
export const BUDDY_RARITIES = [
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
] as const;
export type BuddyRarity = (typeof BUDDY_RARITIES)[number];

export const BUDDY_SPECIES = [
  'duck',
  'goose',
  'blob',
  'cat',
  'dragon',
  'octopus',
  'owl',
  'penguin',
  'turtle',
  'snail',
  'ghost',
  'axolotl',
  'capybara',
  'cactus',
  'robot',
  'rabbit',
  'mushroom',
  'chonk',
] as const;
export type BuddySpecies = (typeof BUDDY_SPECIES)[number];

export const BUDDY_EYES = ['·', '✦', '×', '◉', '@', '°'] as const;
export type BuddyEye = (typeof BUDDY_EYES)[number];

export const BUDDY_HATS = [
  'none',
  'crown',
  'tophat',
  'propeller',
  'halo',
  'wizard',
  'beanie',
  'tinyduck',
] as const;
export type BuddyHat = (typeof BUDDY_HATS)[number];

export const BUDDY_STAT_NAMES = [
  'DEBUGGING',
  'PATIENCE',
  'CHAOS',
  'WISDOM',
  'SNARK',
] as const;
export type BuddyStat = (typeof BUDDY_STAT_NAMES)[number];

/** 伙伴互动动作清单（顺序即 UI 展示顺序；后端 normalize 直接消费） */
export const BUDDY_INTERACTIONS = [
  'pet',
  'feed',
  'play',
  'talk',
  'compliment',
  'scold',
] as const;
export type BuddyInteractionAction = (typeof BUDDY_INTERACTIONS)[number];

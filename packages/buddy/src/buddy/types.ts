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
import {
  BUDDY_EYES,
  BUDDY_HATS,
  BUDDY_RARITIES,
  BUDDY_SPECIES,
  BUDDY_STAT_NAMES,
  type BuddyEye,
  type BuddyHat,
  type BuddyRarity,
  type BuddySpecies,
  type BuddyStat,
} from '@shared/types/buddy';

export const RARITIES = BUDDY_RARITIES;
export type Rarity = BuddyRarity;

export const duck = 'duck' as const;
export const goose = 'goose' as const;
export const blob = 'blob' as const;
export const cat = 'cat' as const;
export const dragon = 'dragon' as const;
export const octopus = 'octopus' as const;
export const owl = 'owl' as const;
export const penguin = 'penguin' as const;
export const turtle = 'turtle' as const;
export const snail = 'snail' as const;
export const ghost = 'ghost' as const;
export const axolotl = 'axolotl' as const;
export const capybara = 'capybara' as const;
export const cactus = 'cactus' as const;
export const robot = 'robot' as const;
export const rabbit = 'rabbit' as const;
export const mushroom = 'mushroom' as const;
export const chonk = 'chonk' as const;

export const SPECIES = BUDDY_SPECIES;
export type Species = BuddySpecies;

export const EYES = BUDDY_EYES;
export type Eye = BuddyEye;

export const HATS = BUDDY_HATS;
export type Hat = BuddyHat;

export const STAT_NAMES = BUDDY_STAT_NAMES;
export type StatName = BuddyStat;

export type CompanionBones = {
  rarity: Rarity;
  species: Species;
  eye: Eye;
  hat: Hat;
  shiny: boolean;
  stats: Record<StatName, number>;
};

export type CompanionSoul = {
  name: string;
  personality: string;
};

export type Companion = CompanionBones &
  CompanionSoul & {
    hatchedAt: number;
  };

export type StoredCompanion = CompanionSoul & { hatchedAt: number };

export const RARITY_FLOOR: Record<Rarity, number> = {
  common: 5,
  uncommon: 15,
  rare: 25,
  epic: 35,
  legendary: 50,
};

export const RARITY_WEIGHTS = {
  common: 60,
  uncommon: 25,
  rare: 10,
  epic: 4,
  legendary: 1,
} as const satisfies Record<Rarity, number>;

export const RARITY_STARS = {
  common: '★',
  uncommon: '★★',
  rare: '★★★',
  epic: '★★★★',
  legendary: '★★★★★',
} as const satisfies Record<Rarity, string>;

export const RARITY_COLORS = {
  common: 'inactive',
  uncommon: 'success',
  rare: 'permission',
  epic: 'autoAccept',
  legendary: 'warning',
} as const satisfies Record<Rarity, string>;

import type { BuddyStat } from "@shared/types/buddy";
import type {
  BuddyEye,
  BuddyHat,
  BuddyRarity,
  BuddySpecies,
} from "@shared/types/buddy";

export type {
  BuddyEye,
  BuddyHat,
  BuddyRarity,
  BuddySpecies,
  BuddyStat,
} from "@shared/types/buddy";

export interface BuddyCompanion {
  name: string;
  species: BuddySpecies;
  rarity: BuddyRarity;
  eye: BuddyEye;
  hat: BuddyHat;
  shiny: boolean;
  stats: Record<BuddyStat, number>;
  level: number;
  experience: number;
  experienceToNext: number;
  hatchedAt: number;
  personality: string;
}

export interface BuddyInteractionResult {
  companion: BuddyCompanion | null;
  message: string;
}

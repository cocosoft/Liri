/**
 * 项目输出类型元数据（摘要 / 播客 / 学习指南 / 测验 / 闪卡）。
 *
 * 单一事实来源：项目页、输出子页、成果面板共用，避免三处各写一份标签与路径。
 */
import type { ComponentType } from "react";
import {
  FileIcon,
  KnowledgeIcon,
  ModelIcon,
  UsersIcon,
  ZapIcon,
} from "@/assets/icons";

export interface CreationItem {
  id: string;
  labelKey: string;
  path: string;
  descriptionKey: string;
  icon: ComponentType<{ size?: number; className?: string }>;
}

export const CREATION_ITEMS: CreationItem[] = [
  {
    id: "summary",
    labelKey: "projects.creationSummaryLabel",
    path: "summary",
    descriptionKey: "projects.creationSummaryDesc",
    icon: ZapIcon,
  },
  {
    id: "podcast",
    labelKey: "projects.creationPodcastLabel",
    path: "podcast",
    descriptionKey: "projects.creationPodcastDesc",
    icon: UsersIcon,
  },
  {
    id: "study-guide",
    labelKey: "projects.creationStudyGuideLabel",
    path: "study-guide",
    descriptionKey: "projects.creationStudyGuideDesc",
    icon: KnowledgeIcon,
  },
  {
    id: "quiz",
    labelKey: "projects.creationQuizLabel",
    path: "quiz",
    descriptionKey: "projects.creationQuizDesc",
    icon: ModelIcon,
  },
  {
    id: "flashcards",
    labelKey: "projects.creationFlashcardsLabel",
    path: "flashcards",
    descriptionKey: "projects.creationFlashcardsDesc",
    icon: FileIcon,
  },
];

/** 按 id 查 CreationItem（供输出子页读取） */
export function getCreationItem(id: string): CreationItem | undefined {
  return CREATION_ITEMS.find((c) => c.id === id);
}

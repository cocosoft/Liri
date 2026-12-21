/**
 * QuickCreateCards — 三个创建卡片（垂直排列）
 * AI 写文档 / 表格生成 / 演示制作
 */

import { useTranslation } from "react-i18next";

interface QuickCreateCard {
  id: string;
  icon: string;
  label: string;
  description: string;
  onClick: () => void;
}

interface QuickCreateCardsProps {
  /** 点击卡片后的回调（如聚焦 ChatInput 并填入提示词） */
  onCardClick: (prompt: string) => void;
}

const CARDS: Array<Omit<QuickCreateCard, "onClick"> & { prompt: string }> = [
  {
    id: "doc",
    icon: "🪄",
    label: "AI 写文档",
    description: "创建 Word 文档",
    prompt: "请帮我创建一份文档：",
  },
  {
    id: "xlsx",
    icon: "📊",
    label: "表格生成",
    description: "创建 Excel 表格",
    prompt: "请帮我创建一份表格：",
  },
  {
    id: "pptx",
    icon: "📽️",
    label: "演示制作",
    description: "创建 PPT 演示",
    prompt: "请帮我创建一份演示文稿：",
  },
];

export function QuickCreateCards({ onCardClick }: QuickCreateCardsProps) {
  const { t } = useTranslation();

  return (
    <div className="grid grid-cols-3 gap-1.5">
      {CARDS.map((card) => (
        <button
          key={card.id}
          onClick={() => onCardClick(card.prompt)}
          className="flex flex-col items-center gap-1 px-1 py-2 rounded-lg border border-gray-200 
            dark:border-gray-700 bg-white dark:bg-gray-900 
            hover:bg-blue-50 dark:hover:bg-blue-950 
            transition-colors text-left"
          aria-label={card.label}
          title={t(`office.${card.id}Desc`, card.description)}
        >
          <span className="text-lg leading-none" aria-hidden="true">
            {card.icon}
          </span>
          <span className="text-[11px] font-medium text-gray-900 dark:text-white truncate w-full text-center">
            {t(`office.${card.id}`, card.label)}
          </span>
        </button>
      ))}
    </div>
  );
}

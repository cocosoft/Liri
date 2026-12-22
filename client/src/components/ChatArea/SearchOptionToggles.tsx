/**
 * 文件内搜索选项按钮组（区分大小写 / 全词 / 正则），供各预览渲染器复用。
 */

import { useTranslation } from "react-i18next";

export interface SearchMatchOptionsState {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const DEFAULT_SEARCH_MATCH_OPTIONS: SearchMatchOptionsState = {
  caseSensitive: false,
  wholeWord: false,
  regex: false,
};

interface SearchOptionTogglesProps {
  value: SearchMatchOptionsState;
  onChange: (next: SearchMatchOptionsState) => void;
  /** 浅色工具栏（默认）或深色代码块工具栏 */
  variant?: "light" | "dark";
  /** 测试 id 前缀，如 docx-search → docx-search-case */
  testIdPrefix: string;
}

export default function SearchOptionToggles({
  value,
  onChange,
  variant = "light",
  testIdPrefix,
}: SearchOptionTogglesProps) {
  const { t } = useTranslation();
  const buttonClass = (active: boolean) => {
    const base =
      "flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px]";
    if (variant === "dark") {
      return `${base} ${
        active
          ? "border-blue-500 bg-blue-600 text-white"
          : "border-gray-600 text-gray-300 hover:bg-gray-700"
      }`;
    }
    return `${base} ${
      active
        ? "border-blue-500 bg-blue-600 text-white"
        : "border-gray-300 text-gray-600 hover:bg-gray-100 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700"
    }`;
  };
  const toggle = (key: keyof SearchMatchOptionsState) => {
    onChange({ ...value, [key]: !value[key] });
  };
  const caseLabel = t("office.codeSearchCaseSensitive", "区分大小写");
  const wholeWordLabel = t("office.codeSearchWholeWord", "全词匹配");
  const regexLabel = t("office.codeSearchRegex", "正则表达式");

  return (
    <>
      <button
        type="button"
        aria-pressed={value.caseSensitive}
        aria-label={caseLabel}
        title={caseLabel}
        data-testid={`${testIdPrefix}-case`}
        onClick={() => toggle("caseSensitive")}
        className={buttonClass(value.caseSensitive)}
      >
        Aa
      </button>
      <button
        type="button"
        aria-pressed={value.wholeWord}
        aria-label={wholeWordLabel}
        title={wholeWordLabel}
        data-testid={`${testIdPrefix}-whole-word`}
        onClick={() => toggle("wholeWord")}
        className={buttonClass(value.wholeWord)}
      >
        W
      </button>
      <button
        type="button"
        aria-pressed={value.regex}
        aria-label={regexLabel}
        title={regexLabel}
        data-testid={`${testIdPrefix}-regex`}
        onClick={() => toggle("regex")}
        className={buttonClass(value.regex)}
      >
        .*
      </button>
    </>
  );
}

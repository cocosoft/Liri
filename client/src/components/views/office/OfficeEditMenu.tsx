/**
 * Office 预览工具栏「编辑」菜单（2026-12-25）。
 * 按当前 .docx/.xlsx/.pptx 文件列出常用编辑动作；点击后将指令（含当前文件与锚点）
 * 填入右侧 AI 输入框并聚焦，编辑仍统一走 office:edit（保留审批/历史/差异/撤销）。
 */
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOfficeStore } from "../../../stores/officeStore";
import { fillOfficeChatInput } from "./officeChatInput";

type EditActionContext = "range" | "slide" | "paragraph";

interface EditActionDef {
  key: string;
  labelKey: string;
  labelDefault: string;
  context?: EditActionContext;
}

const DOCX_ACTIONS: EditActionDef[] = [
  {
    key: "replaceText",
    labelKey: "office.editActReplaceText",
    labelDefault: "替换文本（说明旧文本与新文本）",
  },
  {
    key: "formatParagraph",
    labelKey: "office.editActFormatParagraph",
    labelDefault:
      "设置段落格式（说明段落及加粗、斜体、下划线、字体、字号、颜色、行距、段间距）",
    context: "paragraph",
  },
  {
    key: "headerFooter",
    labelKey: "office.editActHeaderFooter",
    labelDefault: "设置页眉页脚文本",
  },
  {
    key: "addTable",
    labelKey: "office.editActAddTable",
    labelDefault: "新建表格（说明行列与内容）",
  },
  {
    key: "tableRows",
    labelKey: "office.editActTableRows",
    labelDefault: "表格行/列增删（说明表格序号、行/列号与内容）",
  },
  {
    key: "pageBreak",
    labelKey: "office.editActPageBreak",
    labelDefault: "插入分页符（正文末尾）",
  },
  {
    key: "mergeTableCells",
    labelKey: "office.editActMergeTableCells",
    labelDefault: "合并/取消合并表格单元格（说明表格序号、行、列与范围）",
  },
  {
    key: "pageSetup",
    labelKey: "office.editActPageSetup",
    labelDefault: "页面设置（纸张、方向、页边距）",
  },
  {
    key: "metadata",
    labelKey: "office.editActMetadata",
    labelDefault: "文档属性（标题、作者、主题、关键词、描述）",
  },
  {
    key: "fillTemplate",
    labelKey: "office.editActFillTemplate",
    labelDefault: "模板占位符填充（说明数据）",
  },
];

const XLSX_ACTIONS: EditActionDef[] = [
  {
    key: "formatCells",
    labelKey: "office.editActFormatCells",
    labelDefault:
      "设置单元格格式（说明区域及加粗、字体、字号、颜色、填充、对齐、数字格式、边框）",
    context: "range",
  },
  {
    key: "setFormula",
    labelKey: "office.editActSetFormula",
    labelDefault: "写入公式（说明目标单元格与公式）",
    context: "range",
  },
  {
    key: "mergeCells",
    labelKey: "office.editActMergeCells",
    labelDefault: "合并单元格（说明区域）",
    context: "range",
  },
  {
    key: "unmergeCells",
    labelKey: "office.editActUnmergeCells",
    labelDefault: "取消合并单元格（说明区域）",
    context: "range",
  },
  {
    key: "autoFilter",
    labelKey: "office.editActAutoFilter",
    labelDefault: "设置自动筛选（说明区域）",
    context: "range",
  },
  {
    key: "rowHeight",
    labelKey: "office.editActRowHeight",
    labelDefault: "设置行高（说明行号与磅值）",
  },
  {
    key: "insertRows",
    labelKey: "office.editActInsertRows",
    labelDefault: "插入空白行（说明起始行与数量）",
  },
  {
    key: "deleteRows",
    labelKey: "office.editActDeleteRows",
    labelDefault: "删除行（说明起始行与数量）",
  },
  {
    key: "insertColumns",
    labelKey: "office.editActInsertColumns",
    labelDefault: "插入空白列（说明起始列与数量）",
  },
  {
    key: "deleteColumns",
    labelKey: "office.editActDeleteColumns",
    labelDefault: "删除列（说明起始列与数量）",
  },
  {
    key: "hideRowsCols",
    labelKey: "office.editActHideRowsCols",
    labelDefault: "隐藏或显示行/列（说明范围）",
  },
  {
    key: "freezePanes",
    labelKey: "office.editActFreezePanes",
    labelDefault: "冻结窗格（说明行数/列数）",
  },
  {
    key: "columnWidth",
    labelKey: "office.editActColumnWidth",
    labelDefault: "设置列宽（说明列与宽度）",
  },
  {
    key: "sheetManage",
    labelKey: "office.editActSheetManage",
    labelDefault: "管理工作表（新增、重命名、删除）",
  },
  {
    key: "fillTemplate",
    labelKey: "office.editActFillTemplate",
    labelDefault: "模板占位符填充（说明数据）",
  },
];

const PPTX_ACTIONS: EditActionDef[] = [
  {
    key: "formatShape",
    labelKey: "office.editActFormatShape",
    labelDefault:
      "设置文本格式（说明页码、形状及加粗、斜体、下划线、字体、字号、颜色、对齐）",
    context: "slide",
  },
  {
    key: "slideNotes",
    labelKey: "office.editActSlideNotes",
    labelDefault: "设置演讲者备注（说明页码与内容）",
    context: "slide",
  },
  {
    key: "slideBackground",
    labelKey: "office.editActSlideBackground",
    labelDefault: "设置幻灯片背景色（说明页码与颜色，none 清除）",
    context: "slide",
  },
  {
    key: "slideSize",
    labelKey: "office.editActSlideSize",
    labelDefault: "设置幻灯片尺寸（16:9 / 4:3 或宽高）",
  },
  {
    key: "slideAdd",
    labelKey: "office.editActSlideAdd",
    labelDefault: "新增空白幻灯片（说明插入位置）",
    context: "slide",
  },
  {
    key: "slideDuplicate",
    labelKey: "office.editActSlideDuplicate",
    labelDefault: "复制幻灯片（说明页码）",
    context: "slide",
  },
  {
    key: "slideReorder",
    labelKey: "office.editActSlideReorder",
    labelDefault: "重排幻灯片（说明顺序）",
  },
  {
    key: "slideDelete",
    labelKey: "office.editActSlideDelete",
    labelDefault: "删除幻灯片（说明页码）",
    context: "slide",
  },
  {
    key: "fillTemplate",
    labelKey: "office.editActFillTemplate",
    labelDefault: "模板占位符填充（说明数据）",
  },
];

export interface OfficeEditMenuProps {
  fileName: string;
}

export function OfficeEditMenu({ fileName }: OfficeEditMenuProps) {
  const { t } = useTranslation();
  const previewAnchor = useOfficeStore((state) => state.previewAnchor);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const ext = fileName.split(".").pop()?.toLowerCase() ?? "";
  const actions =
    ext === "docx"
      ? DOCX_ACTIONS
      : ext === "xlsx"
        ? XLSX_ACTIONS
        : ext === "pptx"
          ? PPTX_ACTIONS
          : [];

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  if (actions.length === 0) return null;

  const rangeTarget =
    ext === "xlsx" && previewAnchor?.kind === "xlsx"
      ? previewAnchor.range
        ? `${previewAnchor.sheetName}!${previewAnchor.range}`
        : previewAnchor.sheetName
      : null;
  const slidePage =
    ext === "pptx" && previewAnchor?.kind === "pptx"
      ? previewAnchor.slideIndex + 1
      : null;
  const paragraphTarget =
    ext === "docx" &&
    previewAnchor?.kind === "docx" &&
    previewAnchor.paragraphIndex !== undefined
      ? previewAnchor.paragraphIndex + 1
      : null;

  const buildPrompt = (action: EditActionDef): string => {
    const lines = [
      t("office.editMenuPromptPrefix", {
        file: fileName,
        action: t(action.labelKey, action.labelDefault),
      }),
    ];
    if (action.context === "range" && rangeTarget) {
      lines.push(t("office.editMenuRangeHint", { range: rangeTarget }));
    } else if (action.context === "slide" && slidePage !== null) {
      lines.push(t("office.editMenuSlideHint", { page: slidePage }));
    } else if (action.context === "paragraph" && paragraphTarget !== null) {
      lines.push(
        t("office.editMenuParagraphHint", { paragraph: paragraphTarget }),
      );
    }
    return `${lines.join("\n")}\n`;
  };

  const handleSelect = (action: EditActionDef) => {
    setMenuOpen(false);
    fillOfficeChatInput(buildPrompt(action));
  };

  return (
    <div
      ref={menuRef}
      className="relative inline-flex items-center"
      data-testid="office-edit-menu"
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        data-testid="office-edit-menu-btn"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t("office.editMenuTitle", "常用编辑")}
        title={t("office.editMenuTitle", "常用编辑")}
        onClick={() => setMenuOpen((open) => !open)}
        className="px-2 py-0.5 text-xs rounded hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-600 dark:text-gray-400"
      >
        {t("office.editMenu", "编辑")} ▾
      </button>
      {menuOpen && (
        <div
          role="menu"
          aria-label={t("office.editMenuTitle", "常用编辑")}
          data-testid="office-edit-menu-list"
          className="absolute right-0 top-full z-50 mt-1 flex max-h-[420px] w-64 flex-col gap-0.5 overflow-y-auto rounded border border-gray-200 bg-white p-1 shadow-lg dark:border-gray-700 dark:bg-gray-800"
        >
          <div className="px-2 py-1 text-[11px] leading-4 text-gray-500 dark:text-gray-400">
            {t(
              "office.editMenuHint",
              "点击后在右侧 AI 输入框填入编辑指令，可补充参数后发送",
            )}
          </div>
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              role="menuitem"
              data-testid={`office-edit-${action.key}`}
              onClick={() => handleSelect(action)}
              className="rounded px-2 py-1.5 text-left text-xs text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
            >
              {t(action.labelKey, action.labelDefault)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

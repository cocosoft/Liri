import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import hljs from "highlight.js/lib/core";
import "highlight.js/styles/github-dark.css";
import { handleClientError } from "../../utils/handleError";
import { usePreviewFindShortcut } from "../../hooks/usePreviewFindShortcut";
import {
  applySearchHighlights,
  findMatchRanges,
  hasValidSearchPattern,
} from "./pdfSearch";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cmake from "highlight.js/lib/languages/cmake";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import dart from "highlight.js/lib/languages/dart";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import dos from "highlight.js/lib/languages/dos";
import elixir from "highlight.js/lib/languages/elixir";
import erlang from "highlight.js/lib/languages/erlang";
import fsharp from "highlight.js/lib/languages/fsharp";
import go from "highlight.js/lib/languages/go";
import graphql from "highlight.js/lib/languages/graphql";
import groovy from "highlight.js/lib/languages/groovy";
import haskell from "highlight.js/lib/languages/haskell";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import latex from "highlight.js/lib/languages/latex";
import less from "highlight.js/lib/languages/less";
import lua from "highlight.js/lib/languages/lua";
import makefile from "highlight.js/lib/languages/makefile";
import ocaml from "highlight.js/lib/languages/ocaml";
import perl from "highlight.js/lib/languages/perl";
import php from "highlight.js/lib/languages/php";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import protobuf from "highlight.js/lib/languages/protobuf";
import python from "highlight.js/lib/languages/python";
import r from "highlight.js/lib/languages/r";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scala from "highlight.js/lib/languages/scala";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import x86asm from "highlight.js/lib/languages/x86asm";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";

// 注册常用语言（按需加载，减少体积）
hljs.registerLanguage("bash", bash);
hljs.registerLanguage("shell", bash);
hljs.registerLanguage("sh", bash);
hljs.registerLanguage("zsh", bash);
hljs.registerLanguage("fish", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cmake", cmake);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("cs", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("dart", dart);
hljs.registerLanguage("dockerfile", dockerfile);
hljs.registerLanguage("dos", dos);
hljs.registerLanguage("batch", dos);
hljs.registerLanguage("bat", dos);
hljs.registerLanguage("cmd", dos);
hljs.registerLanguage("elixir", elixir);
hljs.registerLanguage("ex", elixir);
hljs.registerLanguage("erlang", erlang);
hljs.registerLanguage("erl", erlang);
hljs.registerLanguage("fsharp", fsharp);
hljs.registerLanguage("fs", fsharp);
hljs.registerLanguage("go", go);
hljs.registerLanguage("graphql", graphql);
hljs.registerLanguage("gql", graphql);
hljs.registerLanguage("groovy", groovy);
hljs.registerLanguage("haskell", haskell);
hljs.registerLanguage("hs", haskell);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("toml", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("js", javascript);
hljs.registerLanguage("jsx", javascript);
hljs.registerLanguage("mjs", javascript);
hljs.registerLanguage("cjs", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("kotlin", kotlin);
hljs.registerLanguage("kt", kotlin);
hljs.registerLanguage("latex", latex);
hljs.registerLanguage("tex", latex);
hljs.registerLanguage("less", less);
hljs.registerLanguage("lua", lua);
hljs.registerLanguage("makefile", makefile);
hljs.registerLanguage("ocaml", ocaml);
hljs.registerLanguage("ml", ocaml);
hljs.registerLanguage("perl", perl);
hljs.registerLanguage("php", php);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("ps1", powershell);
hljs.registerLanguage("properties", properties);
hljs.registerLanguage("protobuf", protobuf);
hljs.registerLanguage("proto", protobuf);
hljs.registerLanguage("python", python);
hljs.registerLanguage("py", python);
hljs.registerLanguage("r", r);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rb", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("rs", rust);
hljs.registerLanguage("scala", scala);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sass", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("swift", swift);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("ts", typescript);
hljs.registerLanguage("tsx", typescript);
hljs.registerLanguage("mts", typescript);
hljs.registerLanguage("cts", typescript);
hljs.registerLanguage("vue", xml);
hljs.registerLanguage("svelte", xml);
hljs.registerLanguage("astro", xml);
hljs.registerLanguage("x86asm", x86asm);
hljs.registerLanguage("asm", x86asm);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("html", xml);
hljs.registerLanguage("yaml", yaml);
hljs.registerLanguage("yml", yaml);

/** 语言别名映射，用于显示友好名称 */
const LANG_DISPLAY: Record<string, string> = {
  bash: "Bash",
  shell: "Shell",
  sh: "Shell",
  zsh: "Zsh",
  fish: "Fish",
  c: "C",
  cmake: "CMake",
  cpp: "C++",
  csharp: "C#",
  cs: "C#",
  css: "CSS",
  dart: "Dart",
  dockerfile: "Dockerfile",
  dos: "Batch",
  batch: "Batch",
  bat: "Batch",
  cmd: "Batch",
  elixir: "Elixir",
  ex: "Elixir",
  erlang: "Erlang",
  erl: "Erlang",
  fsharp: "F#",
  fs: "F#",
  go: "Go",
  graphql: "GraphQL",
  gql: "GraphQL",
  groovy: "Groovy",
  haskell: "Haskell",
  hs: "Haskell",
  ini: "INI / TOML",
  toml: "TOML",
  java: "Java",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  kotlin: "Kotlin",
  kt: "Kotlin",
  latex: "LaTeX",
  tex: "LaTeX",
  less: "Less",
  lua: "Lua",
  makefile: "Makefile",
  ocaml: "OCaml",
  ml: "OCaml",
  perl: "Perl",
  php: "PHP",
  powershell: "PowerShell",
  ps1: "PowerShell",
  properties: "Properties",
  protobuf: "Protobuf",
  proto: "Protobuf",
  python: "Python",
  py: "Python",
  r: "R",
  ruby: "Ruby",
  rb: "Ruby",
  rust: "Rust",
  rs: "Rust",
  scala: "Scala",
  scss: "SCSS / Sass",
  sass: "Sass",
  sql: "SQL",
  swift: "Swift",
  typescript: "TypeScript",
  ts: "TypeScript",
  tsx: "TSX",
  x86asm: "Assembly",
  asm: "Assembly",
  xml: "XML",
  html: "HTML",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
  hcl: "HCL",
  text: "Text",
  plaintext: "Text",
  yaml: "YAML",
  yml: "YAML",
};

interface CodeBlockProps {
  code: string;
  language?: string;
  /** 预览模式：显示行号（开启换行时自动隐藏以保证对齐） */
  showLineNumbers?: boolean;
  /** 预览模式：工具栏显示自动换行开关 */
  wrapToggle?: boolean;
  /** 预览模式：工具栏按钮常显（不依赖 hover） */
  alwaysShowActions?: boolean;
  /** 预览模式：支持文件内搜索（Ctrl/Cmd+F、命中计数与高亮） */
  searchable?: boolean;
  /** 内容因分页只加载了部分（搜索仅覆盖已加载前缀） */
  searchPartial?: boolean;
}

/** 代码块组件：语法高亮 + 复制按钮 + 语言标签（预览模式可叠加行号/换行开关） */
function CodeBlock({
  code,
  language,
  showLineNumbers = false,
  wrapToggle = false,
  alwaysShowActions = false,
  searchable = false,
  searchPartial = false,
}: CodeBlockProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeMatch, setActiveMatch] = useState(-1);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [useRegex, setUseRegex] = useState(false);
  const codeRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  usePreviewFindShortcut(searchable, searchInputRef, openSearch);
  const lineNumbers = useMemo(() => {
    if (!showLineNumbers || wrap || !code) return "";
    const count = code.split("\n").length;
    return Array.from({ length: count }, (_, i) => i + 1).join("\n");
  }, [code, showLineNumbers, wrap]);

  const highlighted = useMemo(() => {
    if (!code) return "";

    const lang = language?.toLowerCase() || "";
    if (lang && hljs.getLanguage(lang)) {
      try {
        return hljs.highlight(code, { language: lang }).value;
      } catch (e) {
        handleClientError(e, {
          module: "components:chat:CodeBlock",
          action: "highlight",
        });
        // 高亮失败时降级为自动检测
      }
    }

    // 自动检测语言
    try {
      return hljs.highlightAuto(code).value;
    } catch (e) {
      handleClientError(e, {
        module: "components:chat:CodeBlock",
        action: "highlightAuto",
      });
      return escapeHtml(code);
    }
  }, [code, language]);

  const searchOptions = useMemo(
    () => ({ caseSensitive, wholeWord, regex: useRegex }),
    [caseSensitive, wholeWord, useRegex],
  );
  const matchCount = useMemo(
    () => (searchable ? findMatchRanges(code, query, searchOptions).length : 0),
    [searchable, code, query, searchOptions],
  );
  const regexInvalid =
    query.trim() !== "" &&
    useRegex &&
    !hasValidSearchPattern(query, searchOptions);
  const activeIndex =
    matchCount === 0
      ? -1
      : ((activeMatch % matchCount) + matchCount) % matchCount;

  /** 在语法高亮后的代码 DOM 上应用/清除搜索高亮（重渲染覆盖高亮后自动补齐） */
  useEffect(() => {
    if (!searchable) return;
    const el = codeRef.current;
    if (!el) return;
    applySearchHighlights(el, query, activeIndex, searchOptions);
    if (query.trim() && activeIndex >= 0) {
      el.querySelector<HTMLElement>(
        "mark.pdf-search-mark-active",
      )?.scrollIntoView?.({ block: "center", behavior: "smooth" });
    }
  }, [searchable, query, activeIndex, highlighted, wrap, searchOptions]);

  const stepMatch = (delta: number) => {
    if (matchCount === 0) return;
    setActiveMatch((prev) => {
      const base = prev < 0 ? (delta > 0 ? -1 : 0) : prev;
      return base + delta;
    });
  };

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
    setActiveMatch(-1);
  };

  const searchNavClass =
    "flex h-5 w-5 items-center justify-center rounded border border-gray-600 text-gray-300 hover:bg-gray-700 disabled:opacity-40";

  const searchOptionClass = (active: boolean) =>
    `flex h-5 min-w-5 items-center justify-center rounded border px-1 text-[10px] ${
      active
        ? "border-blue-500 bg-blue-600 text-white"
        : "border-gray-600 text-gray-300 hover:bg-gray-700"
    }`;

  const resetMatchOnOptionChange = () => {
    setActiveMatch(query.trim() ? 0 : -1);
  };

  const displayLang = language
    ? LANG_DISPLAY[language.toLowerCase()] || language
    : "";

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      handleClientError(e, {
        module: "components:chat:CodeBlock",
        action: "copyToClipboard",
      });
      // 忽略复制失败
    }
  };

  return (
    <div className="relative group my-2 rounded-lg overflow-hidden border border-gray-700">
      {/* 顶部栏：语言名称 + 换行/复制按钮 */}
      <div className="flex items-center justify-between px-4 py-1.5 bg-gray-800 text-gray-400 text-xs">
        <span>{displayLang || "code"}</span>
        <div className="flex items-center gap-3">
          {searchable &&
            (searchOpen ? (
              <div className="flex items-center gap-1">
                <input
                  ref={searchInputRef}
                  autoFocus
                  type="search"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveMatch(event.target.value.trim() ? 0 : -1);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      stepMatch(event.shiftKey ? -1 : 1);
                    } else if (event.key === "Escape") {
                      closeSearch();
                    }
                  }}
                  placeholder={t(
                    "office.codeSearchPlaceholder",
                    "在代码中搜索",
                  )}
                  aria-label={t("office.codeSearchPlaceholder", "在代码中搜索")}
                  data-testid="code-search-input"
                  className="h-6 w-36 rounded border border-gray-600 bg-gray-900 px-2 text-xs text-gray-200 outline-none focus:border-blue-500"
                />
                <button
                  type="button"
                  aria-pressed={caseSensitive}
                  aria-label={t("office.codeSearchCaseSensitive", "区分大小写")}
                  title={t("office.codeSearchCaseSensitive", "区分大小写")}
                  data-testid="code-search-case"
                  onClick={() => {
                    setCaseSensitive((v) => !v);
                    resetMatchOnOptionChange();
                  }}
                  className={searchOptionClass(caseSensitive)}
                >
                  Aa
                </button>
                <button
                  type="button"
                  aria-pressed={wholeWord}
                  aria-label={t("office.codeSearchWholeWord", "全词匹配")}
                  title={t("office.codeSearchWholeWord", "全词匹配")}
                  data-testid="code-search-whole-word"
                  onClick={() => {
                    setWholeWord((v) => !v);
                    resetMatchOnOptionChange();
                  }}
                  className={searchOptionClass(wholeWord)}
                >
                  W
                </button>
                <button
                  type="button"
                  aria-pressed={useRegex}
                  aria-label={t("office.codeSearchRegex", "正则表达式")}
                  title={t("office.codeSearchRegex", "正则表达式")}
                  data-testid="code-search-regex"
                  onClick={() => {
                    setUseRegex((v) => !v);
                    resetMatchOnOptionChange();
                  }}
                  className={searchOptionClass(useRegex)}
                >
                  .*
                </button>
                <span
                  data-testid="code-search-count"
                  className="min-w-[44px] text-center text-[11px] text-gray-400"
                >
                  {query.trim()
                    ? regexInvalid
                      ? t("office.codeSearchInvalidRegex", "正则表达式无效")
                      : matchCount > 0
                        ? t(
                            "office.codeSearchPosition",
                            "{{current}} / {{total}}",
                            {
                              current: activeIndex + 1,
                              total: matchCount,
                            },
                          )
                        : t("office.codeSearchNoResult", "无结果")
                    : ""}
                </span>
                {query.trim() && searchPartial && (
                  <span
                    data-testid="code-search-partial"
                    title={t(
                      "office.codeSearchPartialHint",
                      "仅搜索已加载内容",
                    )}
                    className="text-[10px] text-amber-300"
                  >
                    {t("office.codeSearchPartialHint", "仅搜索已加载内容")}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => stepMatch(-1)}
                  disabled={matchCount === 0}
                  aria-label={t("office.codeSearchPrev", "上一个匹配")}
                  className={searchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M5 15l7-7 7 7"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={() => stepMatch(1)}
                  disabled={matchCount === 0}
                  aria-label={t("office.codeSearchNext", "下一个匹配")}
                  className={searchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M19 9l-7 7-7-7"
                    />
                  </svg>
                </button>
                <button
                  type="button"
                  onClick={closeSearch}
                  aria-label={t("common.close", "关闭")}
                  className={searchNavClass}
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    className="h-3 w-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M6 6l12 12M18 6L6 18"
                    />
                  </svg>
                </button>
              </div>
            ) : (
              <button
                type="button"
                data-testid="code-search-toggle"
                onClick={() => setSearchOpen(true)}
                title={t("office.codeSearch", "搜索")}
                aria-label={t("office.codeSearch", "搜索")}
                className="transition-colors hover:text-gray-200"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  className="h-3.5 w-3.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M21 21l-4.35-4.35M11 18a7 7 0 100-14 7 7 0 000 14z"
                  />
                </svg>
              </button>
            ))}
          {wrapToggle && (
            <button
              type="button"
              onClick={() => setWrap((v) => !v)}
              aria-label={t("chat.wrapCode", "自动换行")}
              aria-pressed={wrap}
              className={`transition-colors hover:text-gray-200 ${
                wrap ? "text-blue-400" : ""
              } ${alwaysShowActions ? "" : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}
            >
              {t("chat.wrapCode", "自动换行")}
            </button>
          )}
          <button
            onClick={handleCopy}
            // P2-5（2026-09-27 审计）：原仅 hover 可见 ⇒ 触摸/键盘用户不可达；补
            // focus-visible 显示 + aria-label（复制失败的反馈仍由状态文案承担）
            aria-label={copied ? t("chat.copiedCode") : t("chat.copyCode")}
            className={`transition-opacity hover:text-gray-200 ${
              alwaysShowActions
                ? ""
                : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            }`}
          >
            {copied ? t("chat.toastCopied") : t("common.copy")}
          </button>
        </div>
      </div>

      {/* 代码内容 */}
      <pre
        className={`bg-gray-900 text-gray-100 p-4 text-sm leading-relaxed ${
          wrap ? "whitespace-pre-wrap break-words" : "overflow-x-auto"
        }`}
      >
        {lineNumbers ? (
          <div className="flex">
            <span
              className="select-none whitespace-pre pr-3 text-right text-gray-500"
              aria-hidden="true"
            >
              {lineNumbers}
            </span>
            <code
              ref={codeRef}
              className={`hljs min-w-0 flex-1 whitespace-pre${safeLangClass(language)}`}
              dangerouslySetInnerHTML={{ __html: highlighted }}
            />
          </div>
        ) : (
          <code
            ref={codeRef}
            className={`hljs${safeLangClass(language)}`}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        )}
      </pre>
    </div>
  );
}

/** HTML 转义 */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** N7 修复：语言名消毒——只允许安全字符，原 `language-${language}` 直接拼入
 * className（AI 输出可注入任意类名污染 CSS 选择器面） */
function safeLangClass(language?: string): string {
  if (!language) return "";
  const lang = language.toLowerCase();
  if (!/^[a-z0-9_+-]+$/.test(lang)) return "";
  return ` language-${lang}`;
}

export default CodeBlock;

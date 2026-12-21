// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * OOXML / Office 扩展命名空间与前端渲染资源真源。
 *
 * 供 docx / pptx 富内容注入（公式 OMML、a14 扩展）与 HTML 渲染脚本共用，
 * 避免同一命名空间/资源 URL 在多个生成器文件中重复硬编码。
 */

/** OMML 数学命名空间（Word / PowerPoint 公式） */
export const OOXML_MATH_NS =
  'http://schemas.openxmlformats.org/officeDocument/2006/math';

/** Markup Compatibility 命名空间（mc:AlternateContent / mc:Choice） */
export const OOXML_MC_NS =
  'http://schemas.openxmlformats.org/markup-compatibility/2006';

/** Office 2010 DrawingML 扩展命名空间（PowerPoint 段落内公式 a14:m） */
export const OFFICE_A14_DRAWING_NS =
  'http://schemas.microsoft.com/office/drawing/2010/main';

/** KaTeX 静态资源 CDN 前缀（HTML 文档数学公式渲染） */
export const KATEX_CDN_BASE = 'https://cdn.jsdelivr.net/npm/katex@0.16.22';

/** Mermaid ESM 模块 CDN 地址（HTML 文档流程图渲染） */
export const MERMAID_CDN_MODULE_URL =
  'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';

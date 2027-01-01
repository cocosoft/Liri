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
 * 常量统一导出索引
 * 提供所有常量模块的统一导入入口
 */

export * from './network.js';
export * from './common.js';
export * from './figures.js';
export * from './xml.js';
export * from './toolLimits.js';
export * from './keys.js';

export * from './apiLimits.js';
export * from './oauth.js';
export * from './product.js';
export * from './system.js';
export * from './tools.js';
export * from './toolNameConstants.js';
export * from './files.js';
export * from './ioLimits.js';
// 2026-12-13（方案C）：PDF 稀疏文本判据（media_pdf_extract 的 mode=auto）
export * from './mediaLimits.js';
export * from './cyberRiskInstruction.js';
export * from './outputStyles.js';
export * from './systemPromptSections.js';
// 2026-11-01 P1 解环：constants 的环境变量读取入口（实现由 app 层启动期注入）
export * from './envAccess.js';
export * from './agentTypes.js';

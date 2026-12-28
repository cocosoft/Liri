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
 * 工具系统类型定义索引
 */
export * from './Tool';
export * from './ToolUseContext';
export * from './ToolResult';
export * from '@openliri/infra/utils/toolContract/ToolProgress';
export * from '@openliri/infra/utils/toolContract/ToolDef';
export * from '@openliri/infra/utils/toolContract/PermissionContext';
export * from '@openliri/infra/utils/toolContract/PermissionResult';
// 2026-10-01 子批 A：工具**输出类型**的规范化出口。UI 组件（ui 层）只需读输出字段，
// 经本 `types` 子入口引用可同时满足：① 不产生 app -> ui 倒挂（ui -> app 合法）；
// ② 走模块规范子入口（R03-002 对 `types` 段豁免），而不是直插工具实现文件所在子目录。
// 2026-10-19（断环）：工具输出类型下沉到叶子模块 `ToolOutputs`，
// 避免 `types/index` 反向依赖工具实现（`BaseTool → types/index → ClipboardTool → BaseTool`）。
export type {
  ClipboardOutput,
  ImageEditOutput,
} from '@openliri/infra/utils/toolContract/ToolOutputs';

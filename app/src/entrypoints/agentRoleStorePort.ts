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
 * 组合根：注册 tool-agent 的 AgentRoleStore 端口（唯一接线实现）。
 *
 * 必须在任何 `AgentTool` 构造前完成：`AgentTool` 构造函数会 fire-and-forget
 * 刷新可用子代理类型名，而 `DIContainer.bootstrap` 的 SPI 装配晚于
 * `initializeEnvironment()`（工具系统预加载）。早注册可避免 schema 只能保留
 * 内置快照并产生“AgentRoleStore 端口未注册”告警。
 */
export async function registerAgentRoleStorePort(): Promise<void> {
  const { registerAgentRoleStoreProvider } =
    await import('@openliri/tool-agent/AgentTool/agentRolePort');
  const { getAgentRoleStore } =
    await import('@modules/workspace/AgentRoleStore');
  registerAgentRoleStoreProvider(() => getAgentRoleStore());
}

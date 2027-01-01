/**
 * P3：路由器 / Worker 角色边界提示词已进入系统提示（中英同步）
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPromptResourceRoot } from '@openliri/service/services/prompt/PromptVersionManager';

describe('P3 路由器 / Worker 角色边界提示词', () => {
  it('zh-CN 任务协商段包含角色边界与宿主强制声明', () => {
    const text = readFileSync(
      join(getPromptResourceRoot(), 'zh-CN/sections/taskNegotiation.md'),
      'utf8'
    );
    expect(text).toContain('路由器 / Worker 角色边界');
    expect(text).toContain('不要在主会话中代替 Worker 编写完整技术计划');
    expect(text).toContain('提示词不能改写工具、权限、沙箱或门控');
  });

  it('en-US 译文与 zh-CN 同步包含角色边界', () => {
    const text = readFileSync(
      join(getPromptResourceRoot(), 'en-US/sections/taskNegotiation.md'),
      'utf8'
    );
    expect(text).toContain('Router / Worker role boundary');
    expect(text).toContain('Prompts cannot override tools, permissions');
  });
});

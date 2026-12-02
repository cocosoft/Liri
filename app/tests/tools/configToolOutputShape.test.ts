// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `config` 出参形态（B3，2026-12-02）。
 *
 * 背景：`ConfigTool` 此前把主载荷塞在 `output`（且 `get` 直接把任意类型赋值给
 * `output: string`）⇒ `mapToolExecutionResult` 映射后 HTTP 出口为
 * `{data:null, result:<载荷>}`，与其它工具（`data` 为主载荷）不一致，消费方需双读。
 *
 * 本案钉住两件事：
 * ① 主载荷在 `data`（结构化）；
 * ② `output` 恒为**字符串**（同载荷的文本渲染，不再承载原值）。
 *
 * 只读：仅调用 `list` / `get`，不改配置。
 */

import { describe, expect, it } from 'bun:test';
import { ConfigTool } from '@openliri/tool-task';

const CTX = {} as never;

describe('config：data 为主载荷，output 为文本渲染（B3）', () => {
  const tool = new ConfigTool();

  it('list ⇒ data 为配置对象，output 为同载荷的 JSON 文本', async () => {
    const r = await tool.execute({ action: 'list' }, CTX);
    expect(r.success).toBe(true);
    expect(typeof r.data).toBe('object');
    expect(r.data).not.toBeNull();
    expect(typeof r.output).toBe('string');
    expect(JSON.parse(r.output as string)).toEqual(r.data);
  });

  it('get（取 list 中的首个键）⇒ data 为原值，output 恒为字符串', async () => {
    const listed = await tool.execute({ action: 'list' }, CTX);
    const config = listed.data as Record<string, unknown>;
    const [key, value] = Object.entries(config)[0];
    expect(key).toBeDefined();

    const r = await tool.execute({ action: 'get', key }, CTX);
    expect(r.success).toBe(true);
    expect(r.data).toEqual(value);
    expect(typeof r.output).toBe('string');
    expect(r.output).toBe(
      typeof value === 'string'
        ? value
        : (JSON.stringify(value) ?? String(value))
    );
  });
});

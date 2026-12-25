/**
 * 默认 schema 模板（从 SchemaLoader 拆出）：首次加载时创建开箱即用的 YAML 定义。
 */
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';

const logger = getLogger('knowledge:schema:schemaLoader');

export function ensureDefaultSchemas(schemaDir: string): void {
  if (existsSync(schemaDir)) return;

  mkdirSync(schemaDir, { recursive: true });

  // entities.yaml
  const entitiesYaml = `# 实体类型定义 — 开箱即用
entities:
  - kind: note
    displayName: 笔记
    description: 笔记/文档
    fields:
      title:        { type: string,  required: true,  description: 标题 }
      content:      { type: string,  required: true,  description: 正文 }
      tags:         { type: array,   required: false, description: 标签列表 }
      created_at:   { type: date,    required: false, description: 创建时间 }
      updated_at:   { type: date,    required: false, description: 更新时间 }

  - kind: person
    displayName: 人物
    description: 人物/角色
    fields:
      name:         { type: string,  required: true,  description: 姓名 }
      alias:        { type: string,  required: false, description: 别名 }
      role:         { type: string,  required: false, description: 角色/身份 }
      tags:         { type: array,   required: false, description: 标签列表 }

  - kind: project
    displayName: 项目
    description: 项目/任务
    fields:
      name:         { type: string,  required: true,  description: 项目名称 }
      status:       { type: string,  required: false, description: 状态 }
      priority:     { type: string,  required: false, description: 优先级 }
      tags:         { type: array,   required: false, description: 标签列表 }

  - kind: topic
    displayName: 话题
    description: 话题/主题
    fields:
      name:         { type: string,  required: true,  description: 话题名称 }
      summary:      { type: string,  required: false, description: 摘要 }
      tags:         { type: array,   required: false, description: 标签列表 }
`;
  writeFileSync(join(schemaDir, 'entities.yaml'), entitiesYaml, 'utf-8');

  // edges.yaml
  const edgesYaml = `# 关系类型定义 — 开箱即用
edges:
  - type: relates_to
    displayName: 关联到
    endpoints: { from: note, to: note }
    direction: symmetric
    attributes:
      weight: { type: number, required: false, description: 关联强度 }

  - type: mentions
    displayName: 提及
    endpoints: { from: note, to: person }
    direction: directed
    attributes:
      context: { type: string, required: false, description: 上下文 }

  - type: created_by
    displayName: 创建者
    endpoints: { from: note, to: person }
    direction: directed

  - type: part_of
    displayName: 属于
    endpoints: { from: note, to: project }
    direction: directed

  - type: wiki_link
    displayName: Wiki 链接
    description: 知识库页面间的 [[link]] 双向链接
    endpoints: { from: note, to: note }
    direction: symmetric
    attributes:
      source: { type: string, required: false, description: 来源标识 }
`;
  writeFileSync(join(schemaDir, 'edges.yaml'), edgesYaml, 'utf-8');

  // xref.yaml
  const xrefYaml = `# 双向链接契约 — 开箱即用
xref:
  - from: mentions
    to: created_by
    auto: true
    bidirectional: true
  - from: relates_to
    to: relates_to
    auto: true
    bidirectional: true
`;
  writeFileSync(join(schemaDir, 'xref.yaml'), xrefYaml, 'utf-8');

  logger.info('默认 schema 文件已创建', { path: schemaDir });
}

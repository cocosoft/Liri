/**
 * 知识库名称/路径安全校验（从 KnowledgeBaseRegistry 拆出）。
 */
import { resolve } from 'path';
import { isPathWithin } from '@openliri/infra/environment';

/** 非法知识库名称字符：路径分隔符、控制字符、Windows 保留字符 */
const INVALID_BASE_NAME_RE = /[\\/\u0000-\u001f<>:"|?*]/;

/**
 * 校验知识库名称（单段安全名称）并返回 trim 后的值；非法则抛错。
 */
export function assertValidKnowledgeBaseName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('非法知识库名称：不能为空');
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.startsWith('.') ||
    /[. ]$/.test(trimmed) ||
    INVALID_BASE_NAME_RE.test(trimmed)
  ) {
    throw new Error(`非法知识库名称: ${name}`);
  }
  return trimmed;
}

/** 校验名称并确保解析后仍在知识库根目录内 */
export function assertSafeKnowledgeBaseName(
  knowledgeRoot: string,
  name: string
): string {
  const safeName = assertValidKnowledgeBaseName(name);
  const target = resolve(knowledgeRoot, safeName);
  if (
    target === resolve(knowledgeRoot) ||
    !isPathWithin(knowledgeRoot, target)
  ) {
    throw new Error(`非法知识库名称: ${name}`);
  }
  return safeName;
}

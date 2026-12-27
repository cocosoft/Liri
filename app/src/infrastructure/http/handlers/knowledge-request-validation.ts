/** 知识库 HTTP 请求体解析与字段校验（knowledge-handlers 拆分） */

export type JsonObject = Record<string, unknown>;
export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

/** 安全解析 JSON 请求体：仅接受普通对象；非法 JSON/非对象返回 null */
export function parseJsonObjectBody(raw: string): JsonObject | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as JsonObject)
      : null;
  } catch {
    return null;
  }
}

export function validateUploadKnowledge(
  body: JsonObject | null
): ValidationResult<{
  baseName: string;
  filename: string;
  data: string;
  tags?: string[];
  category?: string;
}> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { baseName, filename, data, tags, category } = body;
  if (
    typeof baseName !== 'string' ||
    !baseName.trim() ||
    typeof filename !== 'string' ||
    !filename.trim() ||
    typeof data !== 'string' ||
    data.length === 0
  ) {
    return {
      ok: false,
      error: 'baseName, filename and data are required',
    };
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
  ) {
    return { ok: false, error: 'tags must be an array of strings' };
  }
  if (category !== undefined && typeof category !== 'string') {
    return { ok: false, error: 'category must be a string' };
  }
  return {
    ok: true,
    value: {
      baseName,
      filename,
      data,
      tags: tags as string[] | undefined,
      category,
    },
  };
}

export function validateCompileKnowledge(
  body: JsonObject | null
): ValidationResult<{ force: boolean; domain?: string }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { force, domain } = body;
  if (force !== undefined && typeof force !== 'boolean') {
    return { ok: false, error: 'force must be a boolean' };
  }
  if (
    domain !== undefined &&
    (typeof domain !== 'string' || domain.trim().length === 0)
  ) {
    return { ok: false, error: 'domain must be a non-empty string' };
  }
  return {
    ok: true,
    value: {
      force: force === true,
      domain: typeof domain === 'string' ? domain.trim() : undefined,
    },
  };
}

export function validateBaseTarget(
  body: JsonObject | null
): ValidationResult<{ target: string }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { target } = body;
  if (typeof target !== 'string' || target.trim().length === 0) {
    return { ok: false, error: '缺少 target 名称' };
  }
  return { ok: true, value: { target: target.trim() } };
}

export function validateBatchIds(
  body: JsonObject | null
): ValidationResult<{ ids: string[] }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { ids } = body;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== 'string' || !id.trim())
  ) {
    return { ok: false, error: 'ids array is required' };
  }
  return { ok: true, value: { ids: ids as string[] } };
}

export function validateBatchTag(
  body: JsonObject | null
): ValidationResult<{ ids: string[]; tags: string[] }> {
  const idsResult = validateBatchIds(body);
  if (!idsResult.ok) return idsResult;
  const { tags } = body as JsonObject;
  if (
    !Array.isArray(tags) ||
    tags.length === 0 ||
    tags.some((tag) => typeof tag !== 'string' || !tag.trim())
  ) {
    return { ok: false, error: 'tags array is required' };
  }
  return {
    ok: true,
    value: { ids: idsResult.value.ids, tags: tags as string[] },
  };
}

export function validateCreateKnowledge(
  body: JsonObject | null
): ValidationResult<{ title: string; content: string; category: string }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { title, content, category } = body;
  if (typeof title !== 'string' || title.trim().length === 0) {
    return { ok: false, error: 'title is required' };
  }
  if (content !== undefined && typeof content !== 'string') {
    return { ok: false, error: 'content must be a string' };
  }
  if (category !== undefined && typeof category !== 'string') {
    return { ok: false, error: 'category must be a string' };
  }
  return {
    ok: true,
    value: {
      title: title.trim(),
      content: content ?? '',
      category: category ?? '',
    },
  };
}

export function validateCreateBase(
  body: JsonObject | null
): ValidationResult<{ name: string; label: string; icon?: string }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { name, label, icon } = body;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    typeof label !== 'string' ||
    !label.trim()
  ) {
    return { ok: false, error: 'name and label are required' };
  }
  if (icon !== undefined && typeof icon !== 'string') {
    return { ok: false, error: 'icon must be a string' };
  }
  return {
    ok: true,
    value: { name: name.trim(), label: label.trim(), icon },
  };
}

export function validateSaveFromChat(
  body: JsonObject | null
): ValidationResult<{
  title: string;
  content: string;
  base?: string;
  sessionId?: string;
  source?: string;
}> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { title, content, base, sessionId, source } = body;
  if (
    typeof title !== 'string' ||
    title.trim().length === 0 ||
    typeof content !== 'string' ||
    content.length === 0
  ) {
    return { ok: false, error: 'title and content are required' };
  }
  if (base !== undefined && typeof base !== 'string') {
    return { ok: false, error: 'base must be a string' };
  }
  if (sessionId !== undefined && typeof sessionId !== 'string') {
    return { ok: false, error: 'sessionId must be a string' };
  }
  if (source !== undefined && typeof source !== 'string') {
    return { ok: false, error: 'source must be a string' };
  }
  return { ok: true, value: { title, content, base, sessionId, source } };
}

export function validateUpdateKnowledgeDoc(
  body: JsonObject | null
): ValidationResult<{
  docPath: string;
  content?: string;
  title?: string;
  tags?: string[];
  category?: string;
  base?: string;
}> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { docPath, content, title, tags, category, base } = body;
  if (typeof docPath !== 'string' || docPath.trim().length === 0) {
    return { ok: false, error: 'docPath and content are required' };
  }
  if (content !== undefined && typeof content !== 'string') {
    return { ok: false, error: 'content must be a string' };
  }
  if (base !== undefined && typeof base !== 'string') {
    return { ok: false, error: 'base must be a string' };
  }
  if (!content && !base) {
    return { ok: false, error: 'docPath and content are required' };
  }
  if (title !== undefined && typeof title !== 'string') {
    return { ok: false, error: 'title must be a string' };
  }
  if (category !== undefined && typeof category !== 'string') {
    return { ok: false, error: 'category must be a string' };
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
  ) {
    return { ok: false, error: 'tags must be an array of strings' };
  }
  return {
    ok: true,
    value: {
      docPath,
      content,
      title,
      tags: tags as string[] | undefined,
      category,
      base,
    },
  };
}

export function validateImportFromFile(
  body: JsonObject | null
): ValidationResult<{
  filePath: string;
  baseName?: string;
  tags?: string[];
}> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { filePath, baseName, tags } = body;
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    return { ok: false, error: 'filePath is required' };
  }
  if (baseName !== undefined && typeof baseName !== 'string') {
    return { ok: false, error: 'baseName must be a string' };
  }
  if (
    tags !== undefined &&
    (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string'))
  ) {
    return { ok: false, error: 'tags must be an array of strings' };
  }
  return {
    ok: true,
    value: { filePath, baseName, tags: tags as string[] | undefined },
  };
}

export function validateExportToNotebook(
  body: JsonObject | null
): ValidationResult<{ docPath: string; title?: string }> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { docPath, title } = body;
  if (typeof docPath !== 'string' || docPath.trim().length === 0) {
    return { ok: false, error: 'docPath is required' };
  }
  if (title !== undefined && typeof title !== 'string') {
    return { ok: false, error: 'title must be a string' };
  }
  return { ok: true, value: { docPath: docPath.trim(), title } };
}

export function validateUpdateBase(body: JsonObject | null): ValidationResult<{
  label?: string;
  enabled?: boolean;
  icon?: string;
}> {
  if (!body) return { ok: false, error: '请求体必须为 JSON 对象' };
  const { label, enabled, icon } = body;
  if (label !== undefined && typeof label !== 'string') {
    return { ok: false, error: 'label must be a string' };
  }
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return { ok: false, error: 'enabled must be a boolean' };
  }
  if (icon !== undefined && typeof icon !== 'string') {
    return { ok: false, error: 'icon must be a string' };
  }
  return {
    ok: true,
    value: { label, enabled, icon },
  };
}

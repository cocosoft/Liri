/**
 * Markdown frontmatter 元数据展示（对标 dsh frontmatter 字段列表）
 *
 * - 解析成功：展示 key/value 字段列表（多项/块标量保留多行原文）
 * - 解析失败：原样展示 frontmatter 源码块
 */
interface MarkdownFrontmatterViewProps {
  fields: ReadonlyArray<{ key: string; value: string }> | null;
  raw: string | null;
}

export default function MarkdownFrontmatterView({
  fields,
  raw,
}: MarkdownFrontmatterViewProps) {
  if (fields && fields.length > 0) {
    return (
      <dl
        data-testid="md-frontmatter"
        className="mb-4 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-xs dark:border-gray-700 dark:bg-gray-900"
      >
        {fields.map((field, index) => (
          <div key={`${field.key}-${index}`} className="flex gap-2 py-0.5">
            <dt className="shrink-0 font-medium text-gray-500 dark:text-gray-400">
              {field.key}
            </dt>
            <dd className="min-w-0 whitespace-pre-wrap break-words text-gray-700 dark:text-gray-300">
              {field.value}
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  if (raw) {
    return (
      <pre
        data-testid="md-frontmatter-raw"
        className="mb-4 overflow-x-auto rounded-lg border border-gray-200 bg-gray-50 p-3 text-xs text-gray-600 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-300"
      >
        {raw}
      </pre>
    );
  }
  return null;
}

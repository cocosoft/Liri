import type { CommandResult } from '@modules/commands';
import {
  exportLessonsToPath,
  importLessonsFromPath,
  shortImportFileName,
} from '@modules/tasks';
import {
  fail,
  formatSkippedLine,
  ok,
  parseLessonExportArgs,
  parseLessonImportArgs,
  type LessonCommandDeps,
} from './lessonParsing';

/** /lesson import 命令实现（P2 切片 50 / issue #1805 自 Lesson.ts 抽出） */
export function runLessonImport(
  deps: LessonCommandDeps,
  payload: string
): CommandResult {
  const parsed = parseLessonImportArgs(payload.split(/\s+/).filter(Boolean));
  if (!parsed.ok) return fail(parsed.message);
  const {
    target,
    update,
    dryRun,
    print,
    triggers,
    tools,
    taskTypes,
    minConfidence,
    maxConfidence,
    ids,
    sort,
    order,
    limit,
  } = parsed.value;
  const result = importLessonsFromPath({
    path: target,
    store: deps.store,
    workspaceId: deps.workspaceId(),
    ...(update ? { update: true } : {}),
    ...(dryRun ? { dryRun: true } : {}),
    ...(print ? { print: true } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(taskTypes.length > 0 ? { taskTypes } : {}),
    ...(minConfidence !== undefined ? { minConfidence } : {}),
    ...(maxConfidence !== undefined ? { maxConfidence } : {}),
    ...(ids.length > 0 ? { ids } : {}),
    ...(sort ? { sort } : {}),
    ...(order ? { order } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  const skipLine = formatSkippedLine(
    result.skipped,
    (entry) =>
      `${shortImportFileName(entry.file)}${entry.id ? `(${entry.id})` : ''}`
  );
  const filterHint =
    '\n可用 --trigger / --tool / --task-type / --min-confidence / --max-confidence / --ids 调整筛选；--sort / --order / --limit 控制排序与条数。';
  const metadata = {
    imported: result.imported.length,
    updated: result.updated.length,
    existing: result.existing.length,
    skipped: result.skipped.length,
    ...(dryRun ? { dryRun: true } : {}),
    ...(print ? { print: true } : {}),
  };
  if (result.print) {
    const willWrite = result.imported.length + result.updated.length;
    if (willWrite === 0 && result.existing.length === 0) {
      return ok(
        `[print] 没有可导入的教训（未写台账）${skipLine}${filterHint}`,
        metadata
      );
    }
    return ok(
      [
        `[print] 从 ${target} 解析到 ${willWrite} 条将写入 / ${result.existing.length} 条已存在（未写台账）${skipLine}`,
        result.content ?? '',
      ].join('\n'),
      metadata
    );
  }
  if (result.dryRun) {
    if (
      result.imported.length === 0 &&
      result.updated.length === 0 &&
      result.existing.length === 0
    ) {
      return ok(
        `[dry-run] 没有可导入的教训（未写台账）${skipLine}${filterHint}`,
        metadata
      );
    }
    return ok(
      [
        `[dry-run] 从 ${target} 导入教训（未写台账）：`,
        `  将新增草稿 ${result.imported.length} 条 / 更新 ${result.updated.length} 条 / 已存在 ${result.existing.length} 条${skipLine}`,
        '去掉 --dry-run 即写入。',
      ].join('\n'),
      metadata
    );
  }
  return ok(
    [
      `从 ${target} 导入教训：`,
      `  新增草稿 ${result.imported.length} 条 / 更新 ${result.updated.length} 条 / 已存在 ${result.existing.length} 条${skipLine}`,
      '导入只落项目级草稿：用 /lesson set <id> --correction "…" 补齐后 enable；全局教训请用 /lesson promote。',
    ].join('\n'),
    metadata
  );
}

/** /lesson export 命令实现（P2 切片 50 / issue #1805 自 Lesson.ts 抽出） */
export function runLessonExport(
  deps: LessonCommandDeps,
  payload: string
): CommandResult {
  const parsed = parseLessonExportArgs(payload.split(/\s+/).filter(Boolean));
  if (!parsed.ok) return fail(parsed.message);
  const {
    target,
    format,
    globalOnly,
    projectOnly,
    dryRun,
    print,
    triggers,
    tools,
    taskTypes,
    minConfidence,
    maxConfidence,
    ids,
    sort,
    order,
    limit,
  } = parsed.value;
  const result = exportLessonsToPath({
    path: target,
    store: deps.store,
    workspaceId: deps.workspaceId(),
    ...(format ? { format } : {}),
    ...(globalOnly ? { globalOnly: true } : {}),
    ...(projectOnly ? { projectOnly: true } : {}),
    ...(triggers.length > 0 ? { triggers } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(taskTypes.length > 0 ? { taskTypes } : {}),
    ...(minConfidence !== undefined ? { minConfidence } : {}),
    ...(maxConfidence !== undefined ? { maxConfidence } : {}),
    ...(ids.length > 0 ? { ids } : {}),
    ...(sort ? { sort } : {}),
    ...(order ? { order } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(dryRun ? { dryRun: true } : {}),
    ...(print ? { print: true } : {}),
  });
  if (result.error === 'md_single_requires_one') {
    return fail(
      'Markdown 单文件导出要求恰好 1 条生效教训；请改用目录，或用 --global / --project / --trigger / --min-confidence 收窄'
    );
  }
  if (result.error === 'write_failed') {
    return fail(`导出失败：无法写入 ${result.path}`);
  }
  const skipLine = formatSkippedLine(result.skipped, (entry) => entry.id);
  const filterHint =
    '\n可用 --global / --project / --trigger / --tool / --task-type / --min-confidence / --max-confidence / --ids 调整筛选；--sort / --order / --limit 控制排序与条数。';
  if (result.print) {
    const metadata = {
      format: result.format,
      written: 0,
      planned: result.planned.length,
      print: true,
      skipped: result.skipped.length,
    };
    if (result.planned.length === 0) {
      return ok(
        `没有符合条件的生效教训（print，未写文件）${skipLine}${filterHint}`,
        metadata
      );
    }
    return ok(
      [
        `[print] ${result.planned.length} 条生效教训（${result.format}，未写文件）${skipLine}`,
        result.content ?? '',
      ].join('\n'),
      metadata
    );
  }
  if (result.dryRun) {
    const metadata = {
      path: result.path,
      format: result.format,
      written: 0,
      planned: result.planned.length,
      dryRun: true,
      skipped: result.skipped.length,
    };
    if (result.planned.length === 0) {
      return ok(
        `没有符合条件的生效教训（dry-run，未写入文件）${skipLine}${filterHint}`,
        metadata
      );
    }
    return ok(
      [
        `[dry-run] 将导出 ${result.planned.length} 条生效教训到 ${result.path}（${result.format}），未写入文件${skipLine}`,
        `  ${result.planned.join('、')}`,
        '去掉 --dry-run 即写入。',
      ].join('\n'),
      metadata
    );
  }
  if (result.written.length === 0) {
    return ok(`没有符合条件的生效教训（未写入文件）${skipLine}${filterHint}`, {
      path: result.path,
      format: result.format,
      written: 0,
      planned: 0,
      skipped: result.skipped.length,
    });
  }
  return ok(
    [
      `已导出 ${result.written.length} 条生效教训到 ${result.path}（${result.format}）${skipLine}`,
      `  ${result.written.join('、')}`,
      '提示：JSON 可用 /lesson import 在另一台机器导入为项目级草稿；全局需重新 /lesson promote。',
    ].join('\n'),
    {
      path: result.path,
      format: result.format,
      written: result.written.length,
      planned: result.planned.length,
      skipped: result.skipped.length,
    }
  );
}

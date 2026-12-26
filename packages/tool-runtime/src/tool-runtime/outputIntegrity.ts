// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * outputIntegrity — shell 工具输出的**内容完整性检测与归因**（INV-EC-O3）
 *
 * 契约（`.trae/rules/execution-contract.md` EC-4 / `INV-EC-O3`）：
 * 「编码损坏（乱码 / 替换字符）与内容截断必须被检测并归因，不得以 ok 状态进入模型上下文。」
 *
 * 为什么需要（实证形态）：Windows 上 `exec` / `execFile` / 管道读取不带 `encoding` ⇒ 默认按
 * **UTF-8** 解码，而 `cmd.exe` / `powershell` 对原生程序输出用的是**控制台代码页**（中文环境
 * 常见 936/GBK）。于是中文被解成 `U+FFFD`（替换字符 `�`），模型把乱码当真实内容继续推理。
 * 截断同理：K-5 软截断只有**正文行内提示**，结果层没有任何结构化归因。
 *
 * 判据边界（如实，不臆造）：
 *  - **能**可靠判定：`U+FFFD`（解码时非法字节序列被替换）—— "解码已损坏"的硬指纹；
 *  - **不能**可靠判定：字节合法但**按错编码解释**的 mojibake（如 UTF-8 被按 latin-1 解成
 *    `ä¸æ–‡`）—— 与正常拉丁文本无法静态区分，故不猜（CS06：不可判即如实不判）；
 *  - 显式 GBK 解码（依赖 iconv/iconv-lite）是**后续方案**；落地前只做检测与归因，
 *    不做"尝试修复"（猜错编码会把正文改坏，比乱码更难排查）。
 *
 * 归因口径：命令确实跑完（退出码 0）⇒ 工具级 `success` 保持 `true`；**内容完整性**以
 * ① 模型可见的显式提示 ② 结果 `metadata.contentIntegrity` ③ `truncated` 结构化标记三者表达，
 * 不得静默 ok。
 */

/** UTF-8 解码失败的替换字符（`Buffer.toString('utf8')` / `TextDecoder` 的非法序列产物） */
export const REPLACEMENT_CHAR = '\uFFFD';

export interface ShellOutputIntegrity {
  /** 是否出现解码替换字符（编码已损坏） */
  encodingDamaged: boolean;
  /** 替换字符总数（stdout + stderr） */
  replacementCount: number;
  /**
   * 2026-12-27 Phase 41：仅凭已解码文本无法区分「解码器把非法字节替换成 U+FFFD」
   * 与「源数据本身已含 U+FFFD（例如脚本读取了历史损坏日志后原样打印）」⇒ 标记为歧义。
   */
  replacementSourceAmbiguous?: true;
  /** 受影响流（模型可见提示要指明是哪一段坏了） */
  damagedStreams: Array<'stdout' | 'stderr'>;
  /** 是否发生软截断（正文内另有工具侧提示，此处是结构化归因） */
  truncated: boolean;
}

/** 统计字符串内替换字符个数（`split` 不引入正则，长文本也只扫一遍） */
function countReplacementChars(text: string): number {
  if (!text.includes(REPLACEMENT_CHAR)) return 0;
  return text.split(REPLACEMENT_CHAR).length - 1;
}

/**
 * 组装 shell 工具成功结果的**模型可见正文**并给出完整性归因。
 *
 * 抽取为纯函数的原因：`BashTool.execute` / `PowerShellTool.execute` 都在 R04-001 行数上限附近，
 * 且"提示放在哪、算不算截断"需要可单测（不启子进程即可断言归因）。
 *
 * 提示位置：编码损坏提示放在**正文最前** —— 乱码正文本身不可读，放末尾时模型常已据此
 * 下结论；软截断提示保持各工具原有**行内**位置（含 tail 段，改动会破坏"按尾部定位报错"）。
 */
export function composeShellOutputWithIntegrity(input: {
  stdout: string;
  stderr: string;
  /** 各流是否被软截断（判据由各工具的阈值模块给出，不在此复写） */
  truncatedStreams: Array<'stdout' | 'stderr'>;
  /**
   * stderr 段前缀。各工具既有正文形态不同（bash = `'\n'`；powershell = `'\n[stderr]:\n'`），
   * 归因不得顺手改掉既有拼接形态 ⇒ 由调用方给出，缺省 `'\n'`。
   */
  stderrPrefix?: string;
}): { output: string; integrity: ShellOutputIntegrity } {
  const { stdout, stderr, truncatedStreams } = input;

  const damagedStreams: Array<'stdout' | 'stderr'> = [];
  let replacementCount = 0;
  for (const [name, text] of [
    ['stdout', stdout],
    ['stderr', stderr],
  ] as const) {
    const n = countReplacementChars(text);
    if (n > 0) {
      replacementCount += n;
      damagedStreams.push(name);
    }
  }

  const integrity: ShellOutputIntegrity = {
    encodingDamaged: damagedStreams.length > 0,
    ...(damagedStreams.length > 0 ? { replacementSourceAmbiguous: true } : {}),
    replacementCount,
    damagedStreams,
    truncated: truncatedStreams.length > 0,
  };

  const body = stdout + (stderr ? (input.stderrPrefix ?? '\n') + stderr : '');
  if (!integrity.encodingDamaged) return { output: body, integrity };

  const notice =
    `[content integrity] 检测到 ${replacementCount} 个替换字符（U+FFFD「${REPLACEMENT_CHAR}」），` +
    `受影响: ${damagedStreams.join(' + ')}。\n` +
    `可能原因：命令输出不是 UTF-8（Windows 控制台常见 GBK/936）被误解码，` +
    `或脚本读取/输出了本身已含 ${REPLACEMENT_CHAR} 的源数据（如历史损坏日志/文件）——仅凭输出无法区分。\n` +
    `这些「${REPLACEMENT_CHAR}」不是可靠原文，请勿据此下结论；若源数据本身损坏，切换编码无效，请直接检查源文件。\n` +
    `[需要可读文本时] 先切换控制台编码后重跑（如 \`chcp 65001\`），或让命令把结果写入文件后用 file_read 读取。\n` +
    `---- 以下正文可能不可读 ----\n`;
  return { output: notice + body, integrity };
}

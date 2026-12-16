/**
 * STT 缺失依赖 → 可执行补救动作（G6，2026-12-16）
 *
 * 与 HTTP 侧 voice-handlers 的提示口径保持一致（同一事实源，避免两套说法）。
 */
export interface SttRemediationItem {
  missing: string;
  hint: string;
  command?: string;
}

const STT_REMEDIATION_TABLE: Record<
  string,
  { hint: string; command?: string }
> = {
  faster_whisper: {
    hint: '本地 STT 引擎未安装（需要 Python 3.8+ 与 faster-whisper）',
    command: 'pip install faster-whisper',
  },
  ffmpeg: {
    hint: '缺 ffmpeg，非 WAV 音频无法转码',
    command: 'winget install Gyan.FFmpeg',
  },
  microphone: {
    hint: '麦克风权限被拒，请在系统设置→隐私→麦克风中允许',
  },
  sox: {
    hint: '缺录音依赖 sox',
    command: 'brew install sox',
  },
  'sox or arecord': {
    hint: '缺录音依赖 sox / arecord',
    command: 'sudo apt-get install -y sox',
  },
};

export function buildRemediation(
  missing: readonly string[]
): SttRemediationItem[] {
  const seen = new Set<string>();
  const items: SttRemediationItem[] = [];
  for (const raw of missing) {
    const key = raw.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const entry = STT_REMEDIATION_TABLE[key] ?? {
      hint: `缺少依赖: ${key}`,
    };
    items.push({
      missing: key,
      hint: entry.hint,
      ...(entry.command ? { command: entry.command } : {}),
    });
  }
  return items;
}

export function formatRemediationText(
  items: readonly SttRemediationItem[]
): string {
  return items
    .map(
      (item) =>
        `- ${item.missing}: ${item.hint}${item.command ? `（执行：${item.command}）` : ''}`
    )
    .join('\n');
}

/**
 * 语音输出工具常量
 *
 * 分工裁定（2026-12-16，G10）：生效的「说」能力是 `tts`（speak / list-voices / save，
 * 功能为超集）。本工具保留源码但**不装配**，建议后续废弃并将差异能力并入 `tts` 的 action；
 * 命名与 `voice_input` 同口径统一为下划线小写。
 */
export const VOICE_OUTPUT_TOOL_NAME = 'voice_output';
export const VOICE_OUTPUT_SEARCH_HINT = 'voice output text to speech';
export const VOICE_OUTPUT_ALIASES = ['tts', 'speak', 'synthesize'];
export const VOICE_OUTPUT_SEARCH_TIPS = [
  'tts',
  'speak',
  'synthesize',
  'voice',
  'speech',
  'text to speech',
];

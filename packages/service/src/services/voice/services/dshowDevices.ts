/**
 * FFmpeg dshow 设备清单解析（2026-12-16）
 *
 * 原 `recorder.ts` 只在函数内部用两条正则匹配单个音频设备；
 * 这里抽成公共解析，供音频录音（过滤 audio）与摄像头工具（过滤 video）共用，
 * 避免出现第二份 dshow 解析逻辑（CS01）。
 */
export interface DshowDevice {
  name: string;
  kind: 'audio' | 'video';
}

export function parseDshowDevices(output: string): DshowDevice[] {
  const devices: DshowDevice[] = [];
  const seen = new Set<string>();
  const re = /"([^"]+)"\s*\((video|audio|视频|音频)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(output)) !== null) {
    const name = match[1]?.trim();
    const kindToken = match[2] ?? '';
    const kind: DshowDevice['kind'] = /video|视频/i.test(kindToken)
      ? 'video'
      : 'audio';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    devices.push({ name, kind });
  }
  return devices;
}

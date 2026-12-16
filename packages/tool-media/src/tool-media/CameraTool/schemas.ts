import { z } from 'zod';

export const CameraOutputSchema = z.object({
  action: z.string().optional(),
  file: z.string().optional(),
  device: z.string().optional(),
  durationMs: z.number().optional(),
  capturedAt: z.number().optional(),
  devices: z
    .array(
      z.object({
        name: z.string(),
        kind: z.enum(['audio', 'video']).optional(),
      })
    )
    .optional(),
});

export type CameraOutput = z.infer<typeof CameraOutputSchema>;

/** 模型可见出参 JSON Schema（与 CameraOutputSchema 字段对齐，全部 optional） */
export const CAMERA_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', description: '操作类型' },
    file: { type: 'string', description: '产物文件绝对路径' },
    device: { type: 'string', description: '使用的摄像头设备' },
    durationMs: { type: 'number', description: '录像时长（毫秒）' },
    capturedAt: { type: 'number', description: '采集时间戳（毫秒）' },
    devices: {
      type: 'array',
      description: '摄像头设备列表',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          kind: { type: 'string' },
        },
      },
    },
  },
};

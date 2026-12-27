/**
 * ModelDownloadService 文件校验/checksum/注册启动实现（P2 切片 7 / issue #1382）
 *
 * 自 ModelDownloadService.ts 抽出以守健康度 800 行阈值；行为逐字不变。
 */
import { getLogger } from '@openliri/infra/monitoring';
import {
  AppError,
  ErrorCategory,
  ErrorSeverity,
} from '@openliri/infra/error/types';
import { createHash } from 'crypto';
import { stat, open, unlink } from 'fs/promises';

const logger = getLogger('ai:llama:download');
/** 验证下载模型文件大小与 GGUF 魔数（P2 切片 7 自 ModelDownloadService 抽出） */
export async function verifyDownloadedModelFile(
  filePath: string,
  expectedSizeGB: number
): Promise<number> {
  logger.debug('开始文件大小验证', {
    filePath,
    expectedSizeGB,
  });
  const verifyStart = Date.now();
  const fileStat = await stat(filePath);
  const actualSizeGB = fileStat.size / 1024 ** 3;
  const durationMs = Date.now() - verifyStart;

  logger.info('文件大小验证完成', {
    expectedGB: expectedSizeGB.toFixed(2),
    actualGB: actualSizeGB.toFixed(2),
    fileSizeBytes: fileStat.size,
    filePath,
    durationMs,
  });

  // 允许 10% 的误差
  const tolerance = expectedSizeGB * 0.1;
  const diffGB = Math.abs(actualSizeGB - expectedSizeGB);

  if (diffGB > tolerance) {
    logger.warn('文件大小与预期不符', {
      expectedGB: expectedSizeGB.toFixed(2),
      actualGB: actualSizeGB.toFixed(2),
      diffGB: diffGB.toFixed(2),
      toleranceGB: tolerance.toFixed(2),
      ratio: `${((actualSizeGB / expectedSizeGB) * 100).toFixed(1)}%`,
    });
  } else {
    logger.debug('文件大小在预期范围内', {
      diffGB: diffGB.toFixed(4),
      toleranceGB: tolerance.toFixed(2),
    });
  }

  // AC-3 根因修复（2026-08-20）：GGUF 魔数校验。
  // 事故复盘：CDN 返回的 JSON 错误体（139 字节，如"参数错误：文件路径不能为空"）
  // 曾被当作模型文件落盘，大小校验仅 warn 放行 → llama-server 反复加载失败退避
  // 重启 21 次。魔数不符 = 必然非 GGUF 文件，删除并中断流程，防止残留损坏文件。
  const handle = await open(filePath, 'r');
  let magic = '';
  try {
    const buf = Buffer.alloc(4);
    await handle.read(buf, 0, 4, 0);
    magic = buf.toString('ascii');
  } finally {
    await handle.close();
  }
  if (magic !== 'GGUF') {
    logger.error('GGUF 魔数校验失败，删除损坏文件', {
      filePath,
      actualMagic: JSON.stringify(magic),
      fileSizeBytes: fileStat.size,
      hint: '下载源返回了非 GGUF 内容（通常是 JSON 错误体），已删除防止反复加载失败',
    });
    try {
      await unlink(filePath);
    } catch (unlinkErr) {
      logger.warn('损坏文件删除失败，请手动删除', {
        filePath,
        error: String(unlinkErr),
      });
    }
    throw new AppError(
      `GGUF 魔数校验失败：文件头为 ${JSON.stringify(magic)}（预期 "GGUF"），` +
        `下载源可能返回了错误响应，损坏文件已删除：${filePath}`,
      ErrorCategory.VALIDATION,
      ErrorSeverity.HIGH,
      'GGUF_MAGIC_INVALID',
      {
        filePath,
        expectedMagic: 'GGUF',
        actualMagic: magic,
        fileSizeBytes: fileStat.size,
        hint: '下载源通常返回 JSON 错误体，已自动清理损坏文件，请在模型管理重新下载',
      }
    );
  }
  logger.debug('GGUF 魔数校验通过', { filePath, magic });

  return Math.round(actualSizeGB * 10) / 10;
}

/** 计算模型文件 SHA256 checksum（P2 切片 7 自 ModelDownloadService 抽出） */
export async function calculateModelChecksum(
  filePath: string
): Promise<string> {
  logger.info('开始计算 SHA256 checksum', { filePath });

  const fs = await import('fs');
  const fileStream = fs.createReadStream(filePath);
  const hash = createHash('sha256');
  const calcStart = Date.now();

  return new Promise((resolve, reject) => {
    let bytesHashed = 0;

    fileStream.on('data', (chunk: string | Buffer) => {
      hash.update(chunk);
      bytesHashed += chunk.length;
      // 每 500MB 输出一次进度
      if (bytesHashed % (500 * 1024 * 1024) < chunk.length) {
        logger.debug('checksum 计算中', {
          filePath,
          bytesHashed: `${(bytesHashed / 1024 ** 3).toFixed(2)}GB`,
        });
      }
    });

    fileStream.on('end', () => {
      const checksum = hash.digest('hex');
      const durationMs = Date.now() - calcStart;
      const fileSizeGB = bytesHashed / 1024 ** 3;

      logger.info('SHA256 checksum 计算完成', {
        filePath,
        checksum,
        fileSizeGB: fileSizeGB.toFixed(2),
        durationMs,
        speedMBs: Math.round((fileSizeGB * 1024) / (durationMs / 1000)),
      });
      resolve(checksum);
    });

    fileStream.on('error', (err: Error) => {
      logger.error('checksum 计算失败', {
        filePath,
        errorMessage: err.message,
      });
      reject(err);
    });
  });
}

/** 注册模型并自动启动服务（P2 切片 7 自 ModelDownloadService 抽出；失败只记录不抛错） */
export async function registerAndAutoStartDownloadedModel(
  filePath: string,
  model: {
    modelId: string;
    qualityScore: number;
    suitability: string;
    estimatedRamGB: number;
  }
): Promise<void> {
  const registerStart = Date.now();

  logger.info('开始注册模型并配置自动启动', {
    modelId: model.modelId,
    filePath,
    modelConfig: {
      qualityScore: model.qualityScore,
      suitability: model.suitability,
      estimatedRamGB: model.estimatedRamGB,
    },
  });

  try {
    const { llamaCppServerManager } =
      await import('@modules/ai/local/llama/LlamaCppServerManager.js');

    // 更新配置：设置模型路径并启用自动启动
    logger.debug('更新 llama-server 配置', {
      model: filePath,
      autoStart: true,
    });
    await llamaCppServerManager.updateConfig({
      model: filePath,
      autoStart: true,
    });

    // 启动服务
    logger.info('启动 llama-server 服务', { model: filePath });
    const startStart = Date.now();
    await llamaCppServerManager.start();
    logger.info('llama-server 启动完成', {
      model: filePath,
      startDurationMs: Date.now() - startStart,
    });

    const totalDurationMs = Date.now() - registerStart;
    logger.info('模型注册启动全流程完成', {
      modelId: model.modelId,
      filePath,
      totalDurationMs,
    });
  } catch (err: any) {
    logger.error('模型注册启动失败', {
      modelId: model.modelId,
      filePath,
      errorMessage: err.message,
      errorCode: err.code,
      totalDurationMs: Date.now() - registerStart,
    });
    // 不抛出错误，下载成功即完成
    // 用户可以手动启动服务
  }
}

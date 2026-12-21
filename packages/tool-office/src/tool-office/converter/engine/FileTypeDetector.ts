import { getLogger } from '@openliri/infra/monitoring';
import {
  DOC_PDF_MAGIC,
  DOC_ZIP_MAGIC,
  classifyZipEntries,
} from '@openliri/infra/media/doc/formatDetect';
import { ZipArchive } from '@openliri/infra/media/doc/zipArchive';
import { mimeTypeManager } from '@openliri/infra/media/mime/MimeType';
import type { FileInfo } from './types';
import path from 'path';

const logger = getLogger('tools:converter:detector');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const GIF_MAGIC = Buffer.from('GIF8');
const OGG_MAGIC = Buffer.from('OggS');
const FLAC_MAGIC = Buffer.from('fLaC');
const RIFF_MAGIC = Buffer.from('RIFF');

export class FileTypeDetector {
  detect(filePath: string, fileSize: number): FileInfo {
    const ext = path.extname(filePath).toLowerCase();
    const mimeFromExt = mimeTypeManager.getType(filePath);

    const base: FileInfo = {
      path: filePath,
      extension: ext,
      mimeType: mimeFromExt,
      size: fileSize,
    };

    if (ext && mimeFromExt !== 'application/octet-stream') {
      logger.debug(`第一层扩展名检测匹配`, {
        extension: ext,
        mimeType: mimeFromExt,
      });
      return base;
    }

    return base;
  }

  async detectWithContent(
    filePath: string,
    content: Buffer
  ): Promise<FileInfo> {
    const fileSize = content.length;
    const ext = path.extname(filePath).toLowerCase();
    const mimeFromExt = mimeTypeManager.getType(filePath);

    const baseInfo: FileInfo = {
      path: filePath,
      extension: ext,
      mimeType: mimeFromExt,
      size: fileSize,
    };

    if (ext && mimeFromExt !== 'application/octet-stream') {
      return baseInfo;
    }

    const magicResult = this.detectByMagicBytes(content);
    if (magicResult) {
      logger.debug(`第三层 Magic Bytes 检测匹配`, {
        extension: magicResult.extension,
      });
      // 魔数/内容识别必须保留真实 path 与 size（原实现返回空 path/size）
      return { ...magicResult, path: filePath, size: fileSize };
    }

    const ooxmlResult = this.detectOoxml(content);
    if (ooxmlResult) {
      logger.debug(`第四层 OOXML 内容检测匹配`, {
        extension: ooxmlResult.extension,
      });
      return { ...ooxmlResult, path: filePath, size: fileSize };
    }

    if (this.isTextContent(content)) {
      return {
        ...baseInfo,
        extension: '.txt',
        mimeType: 'text/plain',
      };
    }

    return baseInfo;
  }

  private detectByMagicBytes(content: Buffer): FileInfo | null {
    if (content.length < 8) return null;

    if (this.matchesMagic(content, DOC_PDF_MAGIC)) {
      return this.makeFileInfo('application/pdf', '.pdf');
    }

    if (this.matchesMagic(content, PNG_MAGIC)) {
      return this.makeFileInfo('image/png', '.png');
    }

    if (this.matchesMagic(content, JPEG_MAGIC)) {
      return this.makeFileInfo('image/jpeg', '.jpg');
    }

    if (this.matchesMagic(content, GIF_MAGIC)) {
      return this.makeFileInfo('image/gif', '.gif');
    }

    if (this.matchesMagic(content, OGG_MAGIC)) {
      return this.makeFileInfo('audio/ogg', '.ogg');
    }

    if (this.matchesMagic(content, FLAC_MAGIC)) {
      return this.makeFileInfo('audio/flac', '.flac');
    }

    if (
      this.matchesMagic(content, RIFF_MAGIC) &&
      content.subarray(8, 12).toString() === 'WAVE'
    ) {
      return this.makeFileInfo('audio/wav', '.wav');
    }

    return null;
  }

  private detectOoxml(content: Buffer): FileInfo | null {
    if (!this.matchesMagic(content, DOC_ZIP_MAGIC)) return null;
    // ZIP 最小结构约 22B；不能按 512B 截断（极简/合成 OOXML 可能小于 512B）
    if (content.length < 30) return null;

    // 与 documentReadService 共用同一份容器格式判定（formatDetect.classifyZipEntries），
    // 不再自行扫描条目字符串，避免两套格式判定漂移。
    try {
      const names = ZipArchive.open(content).names();
      const detected = classifyZipEntries(names);
      const extByFormat: Record<string, string> = {
        docx: '.docx',
        xlsx: '.xlsx',
        pptx: '.pptx',
        ofd: '.ofd',
      };
      const ext = extByFormat[detected.format];
      if (ext) {
        return this.makeFileInfo(mimeTypeManager.getType(`file${ext}`), ext);
      }
      if (
        names.includes('META-INF/container.xml') ||
        names.some((n) => n.startsWith('OEBPS/') || n.endsWith('.opf'))
      ) {
        return this.makeFileInfo('application/epub+zip', '.epub');
      }
      return this.makeFileInfo('application/zip', '.zip');
    } catch {
      // @ignore-catch — 损坏的 ZIP 仍按 zip 识别，交由下游转换器报告具体错误
      return this.makeFileInfo('application/zip', '.zip');
    }
  }

  private matchesMagic(content: Buffer, magic: Buffer): boolean {
    if (content.length < magic.length) return false;
    for (let i = 0; i < magic.length; i++) {
      if (content[i] !== magic[i]) return false;
    }
    return true;
  }

  private isTextContent(content: Buffer): boolean {
    const sample = content.subarray(0, Math.min(1024, content.length));
    let nullCount = 0;
    for (let i = 0; i < sample.length; i++) {
      if (sample[i] === 0) {
        nullCount++;
      }
    }
    return nullCount / sample.length < 0.1;
  }

  private makeFileInfo(mimeType: string, extension: string): FileInfo {
    return {
      path: '',
      extension,
      mimeType,
      size: 0,
    };
  }
}

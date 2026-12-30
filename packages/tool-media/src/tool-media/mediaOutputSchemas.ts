/**
 * U-03（2026-10-19）：media 工具族的**模型可见出参结构**（JSON Schema）。
 *
 * 图片处理工具（`media_image_*`）的 `data` 统一来自 `ImageProcessor` 的
 * `ProcessResult`（`src/media/image/ImageProcessor.ts`）⇒ 共用同一份声明，
 * 避免 6 份手写副本各自漂移。
 */
export const IMAGE_PROCESS_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '处理是否成功' },
    filePath: { type: 'string', description: '输出文件路径' },
    originalSize: { type: 'number', description: '原始文件大小（字节）' },
    processedSize: { type: 'number', description: '处理后文件大小（字节）' },
    dimensions: {
      type: 'object',
      description: '处理后的尺寸（处理器能取到时返回）',
      properties: {
        width: { type: 'number', description: '宽度（像素）' },
        height: { type: 'number', description: '高度（像素）' },
      },
      required: ['width', 'height'],
    },
    error: { type: 'string', description: '失败原因（成功时不返回）' },
  },
  required: ['success', 'filePath', 'originalSize', 'processedSize'],
};

/**
 * U-03（2026-10-19）：`media_info` 的出参结构（`MediaStore.MediaFileInfo` 投影）。
 */
export const MEDIA_INFO_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    format: { type: 'string', description: 'MIME 类型（如 image/png）' },
    fileSize: { type: 'number', description: '文件大小（字节）' },
    createdAt: { type: 'number', description: '创建时间（毫秒时间戳）' },
    // #2310：音视频时长（秒），由 ffprobe 探测
    duration: {
      type: 'number',
      description: '音视频时长（秒；仅音视频文件可探测时返回）',
    },
    dimensions: {
      type: 'object',
      description: '图片尺寸（仅图片文件可探测时返回）',
      properties: {
        width: { type: 'number', description: '宽度（像素）' },
        height: { type: 'number', description: '高度（像素）' },
      },
      required: ['width', 'height'],
    },
  },
  required: ['format', 'fileSize', 'createdAt'],
};

/**
 * U-03（2026-10-20）：**单文件产出**类 media 工具的统一出参结构 ——
 * `media_video_compress` / `media_video_extract_audio` / `media_video_extract_thumbnail` /
 * `media_qr_generate` 四者的成功结果都只有「一个输出文件 + 大小（+ 少数附加位）」。
 *
 * 与 `IMAGE_PROCESS_OUTPUT_JSON_SCHEMA` 的区别（有意保留两份，不合并）：
 * 图片族强制 `originalSize`；`media_qr_generate` 的输入是文本、**没有原始文件**，
 * 故此处 `originalSize` 可选。两者的公共键集（success/filePath/processedSize）一致。
 */
export const MEDIA_FILE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '处理是否成功' },
    filePath: { type: 'string', description: '输出文件路径' },
    originalSize: {
      type: 'number',
      description: '输入文件大小（字节；二维码生成无输入文件，不返回）',
    },
    processedSize: { type: 'number', description: '输出文件大小（字节）' },
    captureTime: {
      type: 'number',
      description:
        '缩略图抓取时间点（秒；仅 media_video_extract_thumbnail 返回）',
    },
    error: { type: 'string', description: '失败原因（成功时不返回）' },
  },
  required: ['success', 'filePath', 'processedSize'],
};

/**
 * U-03（2026-10-20）：`media_pdf_extract` 的出参结构。
 *
 * 2026-12-13（方案C）：由"逐页图片列表"扩展为**逐页统一结构**
 * （`blocks` / `tables` / `confidence`）——`mode=render` 仍只填图片字段，
 * `text|ocr|vision|auto` 填文本结构；`truncated` 显式标记按 `maxChars` 的截断。
 */
export const MEDIA_PDF_EXTRACT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '提取是否成功' },
    mode: {
      type: 'string',
      description:
        '实际使用的提取模式：auto / text / ocr / vision / render（出参声明不写 enum —— ' +
        '枚举门禁只校"入参枚举 vs 实现分支"，出参此处无分支可对应）',
    },
    totalPages: { type: 'number', description: 'PDF 总页数' },
    pageCount: { type: 'number', description: '本次返回的页数' },
    totalSize: {
      type: 'number',
      description: '逐页图片大小之和（字节；仅 mode=render）',
    },
    cloudUpload: {
      type: 'boolean',
      description: '是否真的把页面图发送到了云端视觉模型',
    },
    truncated: {
      type: 'boolean',
      description: '是否因 maxChars 上限被截断（可用 pages 继续读取）',
    },
    truncatedAtPage: {
      type: 'number',
      description: '截断发生所在页码（truncated=true 时返回）',
    },
    warnings: {
      type: 'array',
      description: '非致命告警（如本机 OCR 不可用且未允许外传）',
      items: { type: 'string' },
    },
    pages: {
      type: 'array',
      description: '逐页结果（按页码升序）',
      items: {
        type: 'object',
        properties: {
          pageNumber: { type: 'number', description: '页码（从 1 开始）' },
          source: {
            type: 'string',
            description: '该页内容的来源：text / ocr / vision / render',
          },
          blocks: {
            type: 'array',
            description: '文本块（逐行，含 bbox）',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: '行文本' },
                bbox: {
                  type: 'array',
                  description: '[x, y, width, height]（pt）',
                  items: { type: 'number' },
                },
              },
              required: ['text'],
            },
          },
          tables: {
            type: 'array',
            description: '识别出的表格（行 × 列）',
            items: {
              type: 'object',
              properties: {
                rows: {
                  type: 'array',
                  items: { type: 'array', items: { type: 'string' } },
                },
                bbox: { type: 'array', items: { type: 'number' } },
              },
              required: ['rows'],
            },
          },
          confidence: {
            type: 'number',
            description: 'OCR 置信度（仅 source=ocr）',
          },
          charCount: { type: 'number', description: '该页字符数' },
          truncated: {
            type: 'boolean',
            description: '该页是否被截断',
          },
          error: {
            type: 'string',
            description: '该页失败原因（成功时不返回）',
          },
          imagePath: {
            type: 'string',
            description: '该页渲染出的图片路径（ocr/vision/render）',
          },
          format: { type: 'string', description: '图片格式（jpeg/png）' },
          width: { type: 'number', description: '宽度（像素）' },
          height: { type: 'number', description: '高度（像素）' },
        },
        required: ['pageNumber', 'source', 'blocks', 'tables', 'charCount'],
      },
    },
  },
  required: ['success', 'pageCount', 'pages'],
};

/**
 * 2026-12-13（方案 §8 第 5 步）：`doc_inspect` 的出参结构。
 *
 * 只给**概览**（格式 / 页数 / 文本覆盖 / 需识别页 / 引擎可用性 / 建议通道），
 * 不返回正文 —— 正文由 `media_pdf_extract`（PDF）或 `file_read` 取。
 * 字段与方案 §3.4 一致（另加 `success`，与 media 族其它工具同形）。
 */
export const MEDIA_DOC_INSPECT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '概览是否成功' },
    format: {
      type: 'string',
      description:
        'pdf / docx / xlsx / pptx / ofd / wps / unrecognized（魔数优先于扩展名）',
    },
    container: {
      type: 'string',
      description: 'ooxml / pdf / ofd / binary',
    },
    pages: {
      type: 'number',
      description:
        '总页数（PDF 为页、PPTX 为幻灯片、OFD 为版式页；DOCX/XLSX 无页概念，不返回）',
    },
    textCoverage: {
      type: 'string',
      description:
        'full（全部页有文本层）/ partial（部分页稀疏或为空）/ none（完全没有文本层）',
    },
    needsOcrPages: {
      type: 'array',
      description: '文本层稀疏或为空的页码（从 1 起；仅 PDF/PPTX/OFD 可给出）',
      items: { type: 'number' },
    },
    images: {
      type: 'number',
      description:
        '容器内嵌图片文件数（OOXML 的 word|xl|ppt/media/ 与 OFD 的 Res/；PDF 不统计）',
    },
    engines: {
      type: 'object',
      description: '识别引擎可用性（只读探测，不发起推理）',
      properties: {
        textLayer: {
          type: 'boolean',
          description: '该格式是否有进程内文本层抽取器',
        },
        localOcr: {
          type: 'boolean',
          description: '本机 L2 媒体识别通道是否可达（不代表 easyocr 已安装）',
        },
        vision: {
          type: 'boolean',
          description: '任务分工里是否配置了视觉模型',
        },
      },
      required: ['textLayer', 'localOcr', 'vision'],
    },
    recommend: {
      type: 'string',
      description:
        'text / ocr / vision / render+ocr / convert-first（通道形状；vision 仍需 allowCloudUpload=true）',
    },
    nextCallReady: {
      type: 'boolean',
      description:
        '非 PDF 文档格式的读取器就绪状态（读取器依赖可用即 true；缺依赖/无处理器即 false）',
    },
    readinessReason: {
      type: 'string',
      description: '读取器未就绪的原因（仅 nextCallReady=false 时返回）',
    },
    render: {
      type: 'object',
      description:
        '页面渲染就绪状态（只探测不渲染）：ready=true 时可调用 document_render 查看版式',
      properties: {
        ready: { type: 'boolean', description: '渲染后端是否就绪' },
        renderer: {
          type: 'string',
          description: '就绪时的渲染器（pdftoppm / pdfjs / libreoffice+...）',
        },
        reason: {
          type: 'string',
          description: '未就绪原因：missing-backend / unsupported',
        },
        detail: { type: 'string', description: '未就绪的具体说明' },
      },
      required: ['ready'],
    },
    nextCall: {
      type: 'string',
      description:
        '可照抄的下一次调用（按格式分派：无文本层 PDF 且渲染器就绪→document_render；其余 PDF→media_pdf_extract，' +
        'docx/xlsx/pptx/ofd→file_read，wps/doc 等→file_convert）；读取器未就绪时不返回该字段',
    },
  },
  required: [
    'success',
    'format',
    'container',
    'textCoverage',
    'engines',
    'recommend',
  ],
};

/**
 * T-11 Phase A（2026-12-18）：`document_render` 的出参结构（页面图片路径 + 下一步提示）。
 */
export const MEDIA_DOCUMENT_RENDER_OUTPUT_JSON_SCHEMA: Record<string, unknown> =
  {
    type: 'object',
    properties: {
      success: { type: 'boolean', description: '渲染是否成功' },
      format: {
        type: 'string',
        description: '文档格式（pdf / pptx / docx / xlsx）',
      },
      renderer: {
        type: 'string',
        description:
          '实际使用的渲染器（pdftoppm / pdfjs / libreoffice+... / libreoffice-kit+...）',
      },
      pageCount: { type: 'number', description: '本次渲染的页数' },
      totalPages: { type: 'number', description: '文档总页数' },
      pages: {
        type: 'array',
        description: '渲染出的页面图片清单（受管 temp 路径）',
        items: {
          type: 'object',
          properties: {
            page: { type: 'number', description: '页码（从 1 起）' },
            imagePath: { type: 'string', description: '页面图片绝对路径' },
            format: { type: 'string', description: '图片格式（jpg / png）' },
            width: { type: 'number', description: '像素宽度（可得时返回）' },
            height: { type: 'number', description: '像素高度（可得时返回）' },
            bytes: { type: 'number', description: '图片字节数' },
            blank: {
              type: 'boolean',
              description:
                '空白/透明页（复合白底后采样检测）；解码器不可用时不返回该字段',
            },
          },
          required: ['page', 'imagePath', 'format', 'bytes'],
        },
      },
      totalBytes: { type: 'number', description: '渲染图片合计字节数' },
      blankPages: {
        type: 'array',
        description: '检测到的空白/透明页码（没有时省略）',
        items: { type: 'number' },
      },
      missingFonts: {
        type: 'array',
        description: '缺失字体家族（LibreOffice Kit 诊断；没有时省略）',
        items: { type: 'string' },
      },
      nextCallHint: {
        type: 'string',
        description:
          '可照抄的下一步（用 image_analysis(inputPath=..., action="vision") 查看页面像素）',
      },
    },
    required: [
      'success',
      'format',
      'renderer',
      'pageCount',
      'pages',
      'totalBytes',
      'nextCallHint',
    ],
  };

/**
 * U-03（2026-10-20）：`media_qr_decode` 的出参结构（成功时只有解码文本）。
 */
export const MEDIA_QR_DECODE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '解码是否成功' },
    text: { type: 'string', description: '二维码解码出的文本内容' },
  },
  required: ['success', 'text'],
};

/**
 * U-03（2026-10-20）：`media_delete` 的出参结构。
 */
export const MEDIA_DELETE_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '是否删除成功' },
    filePath: { type: 'string', description: '已删除的文件路径' },
  },
  required: ['success', 'filePath'],
};

/**
 * U-03（2026-10-20）：`media_delete_batch` 的出参结构。
 */
export const MEDIA_DELETE_BATCH_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    success: { type: 'boolean', description: '是否全部删除成功' },
    deletedCount: { type: 'number', description: '实际删除成功的文件数' },
    total: { type: 'number', description: '本次请求删除的文件总数' },
    filePaths: {
      type: 'array',
      description: '本次请求删除的文件路径（已通过路径安全校验）',
      items: { type: 'string' },
    },
  },
  required: ['success', 'deletedCount', 'total'],
};

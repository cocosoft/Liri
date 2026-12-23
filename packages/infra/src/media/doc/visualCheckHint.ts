/**
 * 生成 / 编辑后的版式视觉检查下一步提示（T-11 闭环）。
 * 供 doc_generate / office:doc-pipeline / office:edit 等产物输出复用，避免各写一份文案。
 */
export function buildDocumentVisualCheckHint(filePath: string): string {
  return (
    `\n\n版式视觉检查：可调用 document_render(file_path=${JSON.stringify(filePath)}, pageRange="1", attachToContext=true) 渲染页面抽查版式（按需调整 pageRange，单次最多 20 页）；` +
    '若当前模型/协议不支持工具结果图片，可改用返回 imagePath 调 image_analysis(action="vision") 查看。渲染引擎不可用时如实说明"无法验证"，不得判 PASS。'
  );
}

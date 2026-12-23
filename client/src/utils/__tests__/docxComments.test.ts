import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractDocxComments } from "../docxComments";

function buildDocx(files: Record<string, string>): ArrayBuffer {
  const zipped = zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  );
  return zipped.buffer.slice(
    zipped.byteOffset,
    zipped.byteOffset + zipped.byteLength,
  ) as ArrayBuffer;
}

describe("extractDocxComments", () => {
  it("解析批注作者/时间/多段正文，并匹配段落引用文本", () => {
    const input = buildDocx({
      "word/comments.xml":
        '<w:comments xmlns:w="w">' +
        '<w:comment w:id="1" w:author="张三" w:date="2024-06-01T08:00:00Z" w:initials="ZS">' +
        "<w:p><w:r><w:t>请核对</w:t></w:r><w:r><w:t>数据</w:t></w:r></w:p>" +
        "<w:p><w:r><w:t>第二段说明</w:t></w:r></w:p>" +
        "</w:comment>" +
        '<w:comment w:id="2" w:author="李四"><w:p><w:r><w:t>独立批注</w:t></w:r></w:p></w:comment>' +
        "</w:comments>",
      "word/document.xml":
        '<w:document xmlns:w="w"><w:body>' +
        '<w:p><w:r><w:t>这是被批注的正文</w:t></w:r><w:commentRangeStart w:id="1"/>' +
        '<w:r><w:t>关键句</w:t></w:r><w:commentRangeEnd w:id="1"/>' +
        '<w:r><w:commentReference w:id="1"/></w:r></w:p>' +
        "</w:body></w:document>",
    });
    expect(extractDocxComments(input)).toEqual([
      {
        id: "1",
        author: "张三",
        date: "2024-06-01T08:00:00Z",
        initials: "ZS",
        text: "请核对数据\n第二段说明",
        quote: "这是被批注的正文关键句",
      },
      { id: "2", author: "李四", text: "独立批注" },
    ]);
  });

  it("无 comments.xml 或非 zip 输入返回空数组", () => {
    expect(
      extractDocxComments(buildDocx({ "word/document.xml": "<w:document/>" })),
    ).toEqual([]);
    expect(extractDocxComments(new Uint8Array([1, 2, 3]).buffer)).toEqual([]);
  });
});

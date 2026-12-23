import { describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { extractPptxComments } from "../pptxComments";

function buildPptx(files: Record<string, string>): ArrayBuffer {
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

describe("extractPptxComments", () => {
  it("按幻灯片顺序解析批注作者/时间/正文，无批注页返回空数组", () => {
    const input = buildPptx({
      "ppt/presentation.xml":
        '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst>' +
        '<p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/>' +
        "</p:sldIdLst></p:presentation>",
      "ppt/_rels/presentation.xml.rels":
        '<Relationships>' +
        '<Relationship Id="rId1" Type="http://x/slide" Target="slides/slide1.xml"/>' +
        '<Relationship Id="rId2" Type="http://x/slide" Target="slides/slide2.xml"/>' +
        "</Relationships>",
      "ppt/slides/slide1.xml": "<p:sld/>",
      "ppt/slides/slide2.xml": "<p:sld/>",
      "ppt/slides/_rels/slide1.xml.rels":
        '<Relationships><Relationship Id="rIdC" Type="http://x/comments" Target="../comments/comment1.xml"/></Relationships>',
      "ppt/commentAuthors.xml":
        '<p:cmAuthorLst><p:cmAuthor id="0" name="张三" initials="ZS"/><p:cmAuthor id="1" name="李四"/></p:cmAuthorLst>',
      "ppt/comments/comment1.xml":
        '<p:cmLst>' +
        '<p:cm authorId="0" dt="2024-05-01T10:00:00Z"><p:pos x="10" y="20"/><p:text>请核对数据</p:text></p:cm>' +
        '<p:cm authorId="1" dt="2024-05-02T09:30:00Z"><p:text><a:r><a:t>补</a:t></a:r><a:r><a:t>充说明</a:t></a:r></p:text></p:cm>' +
        "</p:cmLst>",
    });
    expect(extractPptxComments(input)).toEqual([
      [
        { author: "张三", date: "2024-05-01T10:00:00Z", text: "请核对数据" },
        { author: "李四", date: "2024-05-02T09:30:00Z", text: "补充说明" },
      ],
      [],
    ]);
  });

  it("非 zip 输入返回空数组", () => {
    expect(extractPptxComments(new Uint8Array([1, 2, 3]).buffer)).toEqual([]);
  });
});

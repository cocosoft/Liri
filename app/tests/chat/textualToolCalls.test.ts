/**
 * 文本工具调用还原（2026-12-04，真机 `session_mx750bpp9ba2bf2918`）
 *
 * 锁定：DSML/invoke 形态的工具调用可从正文还原为真实 tool_calls；
 * 还原不出时返回 null（交回 malformed 续接兜底，不臆造调用）。
 */
import { beforeAll, describe, expect, it } from 'bun:test';

import { recoverTextualToolCalls } from '../../src/chat/textualToolCalls';
import { registerAllParsers } from '../../src/ai/parsers/registerParsers';

beforeAll(() => {
  registerAllParsers();
});

/** 与真机事件同构（DSML 标记 = 两个 U+FF5C 包住 DSML） */
const BAR = String.fromCharCode(0xff5c, 0xff5c);
const DSML = '<' + BAR + 'DSML' + BAR + ' ';

const SAMPLE = [
  '先确认工程位置，再决定排查范围。',
  '',
  DSML + 'calls>',
  DSML + 'invoke name="glob">',
  DSML +
    'parameter name="pattern" string="true">E:/PY/Documents/CODES/PY_APP/package.json</' +
    BAR +
    'DSML' +
    BAR +
    ' parameter>',
  '</' + BAR + 'DSML' + BAR + ' invoke>',
  '</' + BAR + 'DSML' + BAR + ' calls>',
].join('\n');

describe('recoverTextualToolCalls', () => {
  it('DSML invoke 块 ⇒ 还原 glob 调用，正文去掉工具块', () => {
    const recovered = recoverTextualToolCalls(SAMPLE);

    expect(recovered).not.toBeNull();
    expect(recovered!.toolCalls).toHaveLength(1);
    expect(recovered!.toolCalls[0]!.name).toBe('glob');
    expect(recovered!.toolCalls[0]!.arguments).toMatchObject({
      pattern: 'E:/PY/Documents/CODES/PY_APP/package.json',
    });
    expect(recovered!.content).toContain('先确认工程位置');
    expect(recovered!.content).not.toContain('DSML');
  });

  it('普通正文 ⇒ null（不接管正常回答）', () => {
    expect(recoverTextualToolCalls('已经完成排查，结论如下。')).toBeNull();
  });

  it('`<bash><command>` 形态不在解析器覆盖内 ⇒ null（由 malformed 续接兜底）', () => {
    expect(
      recoverTextualToolCalls(
        '<bash>\n<command>dir "E:\\PY"</command>\n</bash>'
      )
    ).toBeNull();
  });
});

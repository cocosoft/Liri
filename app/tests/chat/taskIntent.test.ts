// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * hasResearchIntent 判定单测（P0-3，2026-09-06，Teamwork P1 批次）
 * 验证研究型意图词表命中/不命中边界：多方案权衡/系统性研究类命中；
 * 普通问答/单方案执行类不命中（避免研究模式成本翻倍误伤日常问答）。
 *
 * 2026-10-07（`.trae/specs/pattern-wiring-closure.md` §4「P1」）：新增 `hasVerifyIntent`
 * （`self_verify` 模式的触发信号）同文件覆盖 —— 命中/不命中边界与"防误伤"口径同上。
 */
import { describe, expect, it } from 'bun:test';
import {
  hasImageArtifactIntent,
  hasRefineIntent,
  hasResearchIntent,
  hasVerifyIntent,
  isCapabilityDirectIntent,
  isConsultOnlyIntent,
  isConversationalClosing,
  resolveIntentScope,
} from '../../src/chat/taskIntent';

// 2026-11-07（真机）：单次能力请求否决编排 —— 识图 / 读文件 / 查版本不该走 PDCA
describe('isCapabilityDirectIntent — 单次能力直通判定（2026-11-07）', () => {
  it('单次识图 / 读文件 / 查版本类命中', () => {
    expect(isCapabilityDirectIntent('识别这张图里有什么')).toBe(true);
    expect(isCapabilityDirectIntent('帮我看看这张图')).toBe(true);
    expect(isCapabilityDirectIntent('帮我看下这个图片是什么')).toBe(true);
    expect(isCapabilityDirectIntent('读一下这个文件')).toBe(true);
    expect(isCapabilityDirectIntent('查一下 node 版本')).toBe(true);
    expect(isCapabilityDirectIntent('帮我检查这段代码有没有问题')).toBe(true);
  });

  // 真机复验（2026-11-07）：裸 `写` 曾把「文件里写了什么」误判成写操作 ⇒ 未直通、拉起 PDCA
  it('「写了什么」等只读问句不被当作写操作', () => {
    expect(
      isCapabilityDirectIntent('帮我检查 C:\\tmp\\note.txt 这个文件里写了什么')
    ).toBe(true);
    expect(isCapabilityDirectIntent('看看日志里写了什么')).toBe(true);
  });

  it('多步 / 产出 / 写操作类不命中（交回既有升级判定）', () => {
    expect(isCapabilityDirectIntent('帮我实现一个分页组件')).toBe(false);
    expect(isCapabilityDirectIntent('帮我做个记账软件，分步做完')).toBe(false);
    expect(isCapabilityDirectIntent('识别图片里的文字并整理成表格')).toBe(
      false
    );
    expect(isCapabilityDirectIntent('写一个脚本识别图片')).toBe(false);
    expect(isCapabilityDirectIntent('帮我检查项目里有没有未使用依赖')).toBe(
      false
    );
    expect(isCapabilityDirectIntent('今天天气怎么样')).toBe(false);
    expect(isCapabilityDirectIntent('')).toBe(false);
  });
});

describe('hasResearchIntent — 研究型意图判定（P0-3 触发信号）', () => {
  it('多方案/权衡/选型/可行性类任务命中', () => {
    expect(hasResearchIntent('帮我研究两种方案怎么选，给出选型建议')).toBe(
      true
    );
    expect(
      hasResearchIntent('做一份竞品分析报告，评估三家产品的方案对比')
    ).toBe(true);
    expect(
      hasResearchIntent('对比评估 A/B 两条技术路线的可行性并权衡取舍')
    ).toBe(true);
    expect(hasResearchIntent('系统性地评估三种数据库的选型')).toBe(true);
  });

  it('普通问答/单方案执行类不命中（防误伤）', () => {
    expect(hasResearchIntent('什么是依赖注入？')).toBe(false);
    expect(hasResearchIntent('帮我实现一个分页组件')).toBe(false);
    expect(hasResearchIntent('帮我修复这个报错')).toBe(false);
    expect(hasResearchIntent('解释一下这段代码')).toBe(false);
    expect(hasResearchIntent('')).toBe(false);
  });
});

describe('hasVerifyIntent — 自校验意图判定（P1 触发信号，2026-10-07）', () => {
  it('要求内置校验/质量把关类命中', () => {
    expect(hasVerifyIntent('产出后请做质量把关')).toBe(true);
    expect(hasVerifyIntent('请逐项核对，确保无误后再交付')).toBe(true);
    expect(hasVerifyIntent('执行完先自检一次')).toBe(true);
    expect(hasVerifyIntent('结果校验通过才输出')).toBe(true);
  });

  it('普通问答/普通执行类不命中（防误伤）', () => {
    expect(hasVerifyIntent('什么是依赖注入？')).toBe(false);
    expect(hasVerifyIntent('帮我实现一个分页组件')).toBe(false);
    expect(hasVerifyIntent('帮我修复这个报错')).toBe(false);
    expect(hasVerifyIntent('')).toBe(false);
  });

  it('与 hasResearchIntent 不互相误伤（两个信号独立）', () => {
    // 研究型表述不含自校验词 ⇒ verify 信号为假（避免两条规则互抢）
    expect(hasVerifyIntent('帮我研究两种方案怎么选，给出选型建议')).toBe(false);
    // 自校验表述不含研究词 ⇒ research 信号为假
    expect(hasResearchIntent('产出后请做质量把关')).toBe(false);
  });
});

// 2026-11-03（§13）：多轮精修意图 —— 验证线路 deep 档位的触发信号
describe('hasRefineIntent — 多轮精修意图判定（deep 档位信号，2026-11-03）', () => {
  it('要求多轮打磨/反复迭代类命中', () => {
    expect(hasRefineIntent('请多轮打磨这份方案')).toBe(true);
    expect(hasRefineIntent('反复修改到满意为止')).toBe(true);
    expect(hasRefineIntent('迭代优化三轮再给我')).toBe(true);
    expect(hasRefineIntent('先出草稿，再精修两版')).toBe(true);
  });

  it('单轮执行/普通校验类不命中（防误伤）', () => {
    expect(hasRefineIntent('帮我实现一个分页组件')).toBe(false);
    expect(hasRefineIntent('产出后请做质量把关')).toBe(false);
    expect(hasRefineIntent('什么是依赖注入？')).toBe(false);
    expect(hasRefineIntent('')).toBe(false);
  });

  // 2026-11-03（缺口 #6）：`多轮` 必须后接动作词，避免「多轮对话」误判为多轮打磨
  it('「多轮对话」不命中；「多轮打磨」命中', () => {
    expect(hasRefineIntent('我们继续保持多轮对话')).toBe(false);
    expect(hasRefineIntent('请多轮打磨这份方案')).toBe(true);
  });
});

/**
 * P1-1（2026-11-28，真机 `session_mwz477wj251057474e`）：造图意图判定。
 *
 * 该轮"你画一张鹈鹕骑自行车的图片。SVG的吧。"因 `hasImages=false` 把 `image` 类全裁掉，
 * 模型只能用 bash 自寻 SVG→PNG 渲染器（38 次工具调用 / 15 次失败 / circuit_breaker）。
 */
describe('hasImageArtifactIntent — 造图意图（2026-11-28）', () => {
  it('造图动词 + 图类产物 ⇒ 命中', () => {
    expect(
      hasImageArtifactIntent('你画一张鹈鹕骑自行车的图片。SVG的吧。')
    ).toBe(true);
    expect(hasImageArtifactIntent('生成一张海报')).toBe(true);
    expect(hasImageArtifactIntent('帮我画个 logo')).toBe(true);
    expect(hasImageArtifactIntent('做一张流程图的示意图')).toBe(true);
    expect(hasImageArtifactIntent('把这张图转成 png')).toBe(true);
    expect(hasImageArtifactIntent('draw an image of a pelican')).toBe(true);
  });

  it('识图 / 纯提问 ⇒ 不命中（不扩大工具面）', () => {
    expect(hasImageArtifactIntent('这张图里有啥？')).toBe(false);
    expect(hasImageArtifactIntent('这两幅图呢？')).toBe(false);
    expect(hasImageArtifactIntent('如何理解这张图片？')).toBe(false);
    expect(hasImageArtifactIntent('把 logo 挪到右上角')).toBe(false);
    expect(hasImageArtifactIntent('生成一个登录页面')).toBe(false);
    expect(hasImageArtifactIntent('')).toBe(false);
  });

  /**
   * P1-1b（2026-11-28，真机 `session_mwz5kbqt09a7c334dc`）：用户「请据此写一段故事，
   * 并附上图片」不含「画/生成/绘制」等造图动词 ⇒ 旧判据不命中，`image` 类别被裁掉，
   * 模型只能先用 `tool_search` 搜两次（`not-in-task-whitelist`）才拿到 `image_generate`。
   */
  it('「附上 / 配图 / 来张图」式产出要求 ⇒ 命中', () => {
    expect(hasImageArtifactIntent('请据此写一段故事，并附上图片。')).toBe(true);
    expect(hasImageArtifactIntent('写一段文案，再配一张图')).toBe(true);
    expect(hasImageArtifactIntent('给我来张图看看')).toBe(true);
    expect(hasImageArtifactIntent('这个页面加一张图吧')).toBe(true);
  });

  it('「附上 / 配上」但产物不是图 ⇒ 不命中', () => {
    expect(hasImageArtifactIntent('附上一份简历')).toBe(false);
    expect(hasImageArtifactIntent('配上背景音乐')).toBe(false);
    expect(hasImageArtifactIntent('这张配图不错')).toBe(false);
  });
});

// 2026-12-06（真机 session_mxbt7dyl9a56812e89）：纯咨询/讨论轮不得自动建项目、起计划。
describe('isConsultOnlyIntent — 纯咨询/讨论判定', () => {
  it('真机会话原句 ⇒ 命中', () => {
    expect(
      isConsultOnlyIntent(
        '那有没有更好的解决方案呢？例如：运行时就确定运行环境？【注意，我仅仅是与你沟通，征求意见，并不是请你直接改代码】'
      )
    ).toBe(true);
    expect(
      isConsultOnlyIntent(
        'liri如果连安装部署后都不知道所在平台，是不是太弱智了？你在运行过程中，觉得难受，好多是环境影响的？'
      )
    ).toBe(true);
    expect(
      isConsultOnlyIntent(
        '这也是为什么与你商量的原因，需要商量，然后分析，我们再想办法解决。要求是从根源上分析。'
      )
    ).toBe(true);
  });

  it('问句形态（纯提问 / 求分析）⇒ 咨询', () => {
    expect(isConsultOnlyIntent('什么是依赖注入？')).toBe(true);
    expect(isConsultOnlyIntent('这个测试为什么失败？')).toBe(true);
    expect(isConsultOnlyIntent('如何实现登录页？')).toBe(true);
    expect(isConsultOnlyIntent('这个方案可行吗？')).toBe(true);
  });

  it('显式执行请求 ⇒ 不命中（不得拦住真实任务）', () => {
    expect(isConsultOnlyIntent('帮我实现一个分页组件')).toBe(false);
    expect(isConsultOnlyIntent('给我写一个脚本')).toBe(false);
    expect(isConsultOnlyIntent('请检查项目里有没有未使用依赖')).toBe(false);
    expect(isConsultOnlyIntent('能不能帮我写一个脚本？')).toBe(false);
    expect(isConsultOnlyIntent('帮我做个记账软件，分步做完')).toBe(false);
    expect(isConsultOnlyIntent('')).toBe(false);
  });

  it('resolveIntentScope 映射一致', () => {
    expect(resolveIntentScope('需要商量，先分析')).toBe('consult');
    expect(resolveIntentScope('帮我实现分页组件')).toBe('execute');
  });
});

// 2026-12-06（真机 session_mxaxhbevc6e723c708）：收尾/确认类短句不得触发编排。
// 现场：用户说"可以了，仅仅是测试验证。"，因含"测试"被 isExecutionTaskIntent 命中，
// 叠加最近 3 条 user 聚合（前一条 979 字提示词）⇒ 误判复杂任务并启动阶段链。
describe('isConversationalClosing — 收尾/确认/继续判定', () => {
  it('真机原句与常见收尾 ⇒ 命中', () => {
    expect(isConversationalClosing('可以了，仅仅是测试验证。')).toBe(true);
    expect(isConversationalClosing('可以了，只是测试')).toBe(true);
    expect(isConversationalClosing('收到')).toBe(true);
    expect(isConversationalClosing('好的，谢谢！')).toBe(true);
    expect(isConversationalClosing('继续')).toBe(true);
    expect(isConversationalClosing('先这样')).toBe(true);
  });

  it('任务型 / 长文本 / 空串 ⇒ 不命中（防误伤）', () => {
    expect(isConversationalClosing('帮我实现分页组件')).toBe(false);
    expect(
      isConversationalClosing(
        '可以了，但是请继续把剩下的三个模块也实现并补测试'
      )
    ).toBe(false);
    // 长文本（>40 字）一律不当作收尾，避免句中出现"可以了"被误判
    expect(isConversationalClosing(`可以了。${'补充说明'.repeat(12)}`)).toBe(
      false
    );
    expect(isConversationalClosing('')).toBe(false);
  });
});

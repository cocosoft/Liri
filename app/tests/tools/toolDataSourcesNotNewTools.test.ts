/**
 * 门禁：**新数据源不以新增工具承载**（工具治理方案 §5 阶段 3.2 / T1-12-3.2，2026-10-13）。
 *
 * 语义（对齐 D4/D7 的 VFS 收口裁决）：新数据源应**从既有工具面收口** —— 挂到 VFS
 * （`read_vfs`/`list_vfs`/`stat_vfs`/`write_vfs`）或走 MCP（`${server}__${tool}`）——
 * 而不是"每来一个数据源就新增一个内置工具"。本守卫把该约定落为**可失败门禁**：
 * 凡进入**声明面**（`TOOL_NAME_CONSTANTS`，D11-B 工具名唯一来源）的**新**工具名，必须在下方
 * **显式豁免清单 `NEW_TOOL_REGISTRY`** 登记"为何不能挂载 VFS / 走 MCP"的**理由**；缺失即失败
 * （fail-closed，对照 R09-006 状态机登记门禁）。
 *
 * 做法对齐 `tests/channels/channelTruncationGuard.test.ts` / `tests/state/stateMachineHygiene.test.ts`
 * 的源码守卫风格，并复用 `tests/tools/toolNameLists.test.ts` 的"判据来自真实代码而非手写清单"思路。
 *
 * 判据（全部来自真实代码，避免"会随版本漂移的手写清单"而无出处）：
 *   - 声明面（事实源）= `TOOL_NAME_CONSTANTS`（工具类 / loader / 门禁共用，含 flag-gated 名）；
 *   - **基线快照** `FROZEN_TOOL_BASELINE` = 门禁生效时的既有工具名（出处见其注释；**冻结**，
 *     不随代码自动更新 —— 这正是"新增即需登记"的比较基准）；
 *   - 新增 = 声明面 − 基线；新增必须 ∈ `NEW_TOOL_REGISTRY`（键 = 工具名，值 = 理由）；
 *   - `NEW_TOOL_REGISTRY` 与基线**不重叠**；基线不得残留"声明面已不存在"的名（防陈旧）。
 *
 * 注：命名空间工具族（`office:*` / `calendar:*` / `workflow:*` …）的新增由
 * `toolNameLists.test.ts` 的 **G6「运行期注册族快照」** 另行拦截；本门禁只覆盖声明面（内置工具名）。
 */
import { describe, expect, it } from 'bun:test';
import { TOOL_NAME_CONSTANTS } from '../../src/tools/toolNameConstants';

/**
 * **冻结基线**（出处：`src/tools/toolNameConstants.ts` 的 `TOOL_NAME_CONSTANTS`，
 * 2026-10-13 冻结，共 90 项；2026-10-16 `propose_plan` 下线后为 **89 项**）。
 * ⚠️ 这是**快照**，不是"实时清单"：新增工具**不得**改这里，
 * 而应在 `NEW_TOOL_REGISTRY` 登记理由（见文件头判据）。
 * 例外：**移除**工具时须同步删基线项 —— 否则会被下方"基线不陈旧"用例判红（设计如此）。
 */
const FROZEN_TOOL_BASELINE: readonly string[] = [
  'agent',
  'agents_list',
  'ask_user_question',
  'audio_play',
  'bash',
  'brief',
  'broadcast',
  'browser',
  'browser_vision',
  'canvas',
  'channel',
  'clipboard',
  'code_run',
  'computer_use',
  'config',
  'create_project',
  'create_task_list',
  'cron_create',
  'cron_delete',
  'cron_list',
  'cron_stop',
  'doc_generate',
  'enter_worktree',
  'exit_worktree',
  'file_convert',
  'file_edit',
  'file_read',
  'file_write',
  'get_task_list',
  'glob',
  'grep',
  'image',
  'image_analysis',
  'image_display',
  'image_generate',
  'image_svg_generate',
  'kanban',
  'knowledge_save',
  'list_peers',
  'list_vfs',
  'lsp',
  'mcp_auth',
  'mcp_resource',
  'mcp_tool',
  'monitor',
  'music',
  'music_generate',
  'notebook',
  'pdf',
  'plan',
  'powershell',
  'read_project_file',
  'read_vfs',
  'repl',
  'save_conversation',
  'send_message',
  'sessions',
  'sessions_yield',
  'skill',
  'skill_view',
  'skills_list',
  'sleep',
  'sleep_for',
  'sleep_until',
  'stat_vfs',
  'task_output',
  'task_stop',
  'team_create',
  'team_delete',
  'todo_write',
  'tool_search',
  'trace_recording',
  'tts',
  'tungsten',
  'update_task_status',
  'video',
  'video_analysis',
  'video_display',
  'video_generate',
  'web_fetch',
  'web_search',
  'write_project_file',
  'write_vfs',
];

/**
 * **新增工具豁免清单**（键 = 工具名；值 = 非空**理由**）。
 *
 * 语义：基线之后新增的每个声明工具名都必须在此登记 —— 写明**为何不能挂载 VFS / 走 MCP**。
 * 例：`{ mysql_query: '新数据源 MySQL；MCP 侧已有通用 client，直接挂 MCP 更合适（此处暂列待迁移）' }`。
 * ⚠️ 该清单当前为**空**（截至 2026-10-13 无基线后新增工具）。空 ≠ 可忽略：一旦清空机制被绕过，
 * 主门禁用例会立即失败。禁止为"抄进清单但未注册"的名字登记 —— 与 `toolNameLists.test.ts` 同口径。
 */
const NEW_TOOL_REGISTRY: Readonly<Record<string, string>> = {
  // P1（2026-10-30，工具族合并）—— 以下 4 个是**合并入口**，不引入任何新数据源：
  // 旧名（read_vfs/write_vfs/… / cron_* / enter|exit_worktree / *_task_list）全部保留为 alias，
  // 实现体仍是原工具类（见 `src/tools/families/`），因此不构成"新数据源应走 VFS/MCP"的情形。
  vfs: '合并 read_vfs/list_vfs/stat_vfs/write_vfs（同一 VFS 挂载命名空间；实现复用原四个工具）',
  cron: '合并 cron_create/cron_list/cron_stop/cron_delete（同一 CronJobStore；实现复用原四个工具）',
  cron_view: 'cron 族 op=view 的旧名 alias（同一 CronJobStore；非新数据源）',
  cron_edit: 'cron 族 op=edit 的旧名 alias（同一 CronJobStore；非新数据源）',
  cron_run: 'cron 族 op=run 的旧名 alias（同一 CronJobStore；非新数据源）',
  worktree:
    '合并 enter_worktree/exit_worktree（同一工作树状态机；实现复用原两个工具）',
  task_list:
    '合并 create_task_list/get_task_list/update_task_status（同一 taskRegistry；实现复用原三个工具）',
  // 2026-12-07（P0）：本机/开发 HTTP 探测。
  // 不挂 VFS：探测对象是运行中的 HTTP 服务，不是文件挂载；不走 MCP：
  // 需要与 web_fetch 的 SSRF 边界分离（默认仅回环），并由本仓统一控制 allowlist。
  http_probe:
    '本机/开发 HTTP 探测；需独立 allowlist + 回环边界，不能挂 VFS，也不宜经 MCP 转手',
  // 2026-11-23：code_analysis 接线（默认关，受 CODE_ANALYSIS 门控）。
  // 它不是"新数据源"：分析对象是本地代码树，结果直接回给模型，既无 VFS 挂载点语义，
  // 也不宜经 MCP 转手（MCP 侧无对应只读能力）。
  code_analysis:
    '内置只读静态分析（结构/复杂度/依赖/质量），对象是本地代码树而非可挂载数据源；不挂 VFS、不经 MCP，且默认关（CODE_ANALYSIS=false）',
  // 2026-11-23：recall_memory 接线（系统提示词已引用该能力，此前只有实现未注册）。
  // 它不是"新数据源"：检索对象是会话/全局记忆（已在 DB 与 memory.md 中），
  // 无对应 VFS scheme，也不宜经 MCP 转手。
  recall_memory:
    '记忆召回（会话记忆 / 全局长期记忆），只读检索既有记忆数据，不引入新数据源；不挂 VFS、不经 MCP',
  // 2026-12-08（P2）：可执行技能包的沙箱执行入口。
  // 它不是"新数据源"：输入来自已登记的本地技能包目录，不涉及可挂载数据源；
  // 也不宜经 MCP 转手（需与 bash/code_run 共用审批与平台沙箱）。
  skill_run:
    '可执行技能包在平台沙箱内执行入口脚本；输入是本地 skills-executable 目录，不引入新数据源，不挂 VFS、不经 MCP',
  // #2795：工作区单文件删除（与 file_write/file_edit 对称；复用同一路径解析与写路径闸）。
  // 删除是文件系统写操作而非数据源，不能挂 VFS（需要删除审批与回滚 pre-image），也不宜经 MCP 转手。
  file_delete:
    '工作区单文件删除（file_write/file_edit 的对称写操作）；对象是本地文件系统而非可挂载数据源，需复用写路径闸与审批/回滚，不挂 VFS、不经 MCP',
  // 2026-12-15（P0）：技能族 install 成员（skill(op="install") 的旧名 alias）。
  // 不是新数据源：写入 `~/.pyapp/skills` 并走同一注册表热重载链；不挂 VFS、不经 MCP。
  skill_install:
    '技能安装/更新（skill(op="install") 的旧名 alias）；写入既有用户技能目录并热重载，不引入新数据源，不挂 VFS、不经 MCP',
  // 2026-12-13：知识库 7 件**恢复接线**（`be299590d` 2026-09-30「死代码清零」误摘注册，
  // 早于本基线冻结日 2026-10-13 ⇒ 门禁按「基线后新增」处理，须逐条登记理由）。
  // 它们不是新数据源：读写对象是既有 knowledge 索引 / 文档目录（`knowledge_save` 同源），
  // 无对应 VFS scheme，也不宜经 MCP 转手。
  knowledge_search:
    '知识库检索（既有 knowledge 索引）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_write:
    '知识库写入（既有 knowledge 文档目录）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_delete:
    '知识库删除（既有 knowledge 文档目录）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_import:
    '知识库导入（既有文档目录 / JSON 导出文件）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_export:
    '知识库导出（写出到本地目录）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_restore:
    '知识库版本恢复（既有快照历史）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  knowledge_snapshots:
    '知识库版本浏览（既有快照历史，只读）；恢复接线，不引入新数据源；不挂 VFS、不经 MCP',
  // 2026-12-16：语音输入装配接线（原实现已存在但未接入模型工具面）。
  // 不是新数据源：输入为本地音频文件 / 麦克风录音，复用既有 STTRegistry；不挂 VFS、不经 MCP。
  voice_input:
    '语音输入/音频文件转写（复用既有本地 STT 与 voiceService）；输入为本地音频而非可挂载数据源；不挂 VFS、不经 MCP',
  // 2026-12-16：摄像头采集工具（设备枚举 / 拍照 / 限时录像）。
  // 不是新数据源：采集自本机摄像头设备，输出落本地文件；需独立白名单与审批；不挂 VFS、不经 MCP。
  camera:
    '本机摄像头实时采集（需设备白名单、时长上限与审批/审计）；不是可挂载数据源；不挂 VFS、不经 MCP',
  // 2026-12-28（#1817）：上下文主动压缩（模型工具面），操作对象是当前会话上下文。
  // 不是新数据源：不读取外部数据，不挂 VFS、不经 MCP。
  context_compact:
    '模型主动压缩当前会话上下文（会话内建操作）；不是外部数据源；不挂 VFS、不经 MCP',
};

/** 判据（纯函数，供真实门禁与**负向自证**共用）：返回"非基线且未登记理由"的新工具名 */
function findUnregisteredNewTools(
  declared: Iterable<string>,
  baseline: ReadonlySet<string>,
  registry: Readonly<Record<string, string>>
): string[] {
  const registered = new Set(Object.keys(registry));
  return [...declared]
    .filter((name) => !baseline.has(name) && !registered.has(name))
    .sort();
}

const DECLARED = Object.values(TOOL_NAME_CONSTANTS);
const BASELINE = new Set(FROZEN_TOOL_BASELINE);

describe('门禁：新数据源不以新增工具承载（阶段 3.2）', () => {
  it('扫描面非空且关键工具在基线内（防空转导致守卫恒真）', () => {
    expect(DECLARED.length).toBeGreaterThan(50);
    for (const must of [
      'file_read',
      'file_write',
      'write_vfs',
      'read_vfs',
      'bash',
      'grep',
    ]) {
      expect({ tool: must, inBaseline: BASELINE.has(must) }).toEqual({
        tool: must,
        inBaseline: true,
      });
    }
  });

  it('主门禁：声明面中的**新**工具名必须在豁免清单登记理由（缺失即失败）', () => {
    const unregistered = findUnregisteredNewTools(
      DECLARED,
      BASELINE,
      NEW_TOOL_REGISTRY
    );
    // 失败信息即"该如何处置"：把名字加入 NEW_TOOL_REGISTRY 并写明理由，
    // 或（若确应从既有工具面收口）改走 VFS/MCP 而不新增工具。
    expect(unregistered).toEqual([]);
  });

  it('基线不陈旧：基线中的每个名字仍存在于声明面（改名/移除须同步基线）', () => {
    const declared = new Set<string>(DECLARED);
    const stale = [...BASELINE].filter((n) => !declared.has(n)).sort();
    expect(stale).toEqual([]);
  });

  it('豁免清单：每条登记都必须带**非空理由**（"显式且附理由" = 阶段 3.2 验收口径）', () => {
    for (const [name, reason] of Object.entries(NEW_TOOL_REGISTRY)) {
      expect({ name, hasReason: reason.trim().length > 0 }).toEqual({
        name,
        hasReason: true,
      });
    }
  });

  it('豁免清单与基线**不重叠**（同一工具名只能有一处登记）', () => {
    const overlapped = Object.keys(NEW_TOOL_REGISTRY)
      .filter((n) => BASELINE.has(n))
      .sort();
    expect(overlapped).toEqual([]);
  });

  it('门禁自证（负向夹具）：注入探针新增工具 ⇒ 判违规 ⇒ 非恒真', () => {
    // ① 未登记 ⇒ 被捕获（证明门禁能对"新出现的工具名"给出显式拦截）
    // P1（2026-10-30）：合并后的 4 个真名已在 NEW_TOOL_REGISTRY 登记 ⇒ 自证须带上真实登记表
    const probe = [...DECLARED, 'mysql_query'];
    expect(
      findUnregisteredNewTools(probe, BASELINE, NEW_TOOL_REGISTRY)
    ).toEqual(['mysql_query']);
    // ② 登记理由后 ⇒ 放行（证明拦截基于"是否登记"，而非无差别恒真）
    expect(
      findUnregisteredNewTools(probe, BASELINE, {
        ...NEW_TOOL_REGISTRY,
        mysql_query: '挂 MCP generic client 评估中（临时登记）',
      })
    ).toEqual([]);
  });
});

/**
 * SPI 装配：沙箱/诊断/Hook/知识库端口段（P3-3 #1824/#1829 自 spiWiring.ts 抽出）
 */
import type { SpiRegistrationContainer } from './spiWiringCore';

export async function registerSandboxSpis(
  container: SpiRegistrationContainer
): Promise<void> {
  const { markSpiRegistered } = await import('@openliri/kernel/spi');

  // ---- 沙箱 SPI（2026-10-01 D-154；D-157 扩展 `hasWorkspacePermission`；D-200 扩展两个）----
  // security 原直接 import `@modules/sandbox`（infra → app 倒挂 BULK），
  // 现改为经 `ISandboxPort` 解析，实现在此注册（组合根，动态导入避免静态跨层依赖）。
  // D-157：permission 侧的文件权限判定（原直连 `globalWorkspaceManager`）并入**同一端口**。
  // D-200：infrastructure 侧两个 handler（`handler-utils` / `sandbox-handlers`）的取用面并入同一端口。
  {
    const {
      SandboxManager,
      globalWorkspaceManager,
      processRegistry,
      resourceLimitManager,
      resolveSandboxExecutionSignal,
    } = await import('@modules/sandbox');
    // 多租户 P3（2026-10-21）：默认工作区按**请求身份**解析。
    // 走**子路径**而非沙箱桶：本文件是启动面，桶再导出会让这段只在"已认证请求"路径
    // 用到的代码进 eager 图（`lint:startup-graph` 棘轮增长）。子入口已登记为规范入口。
    const {
      getScopedDefaultWorkspace,
      scopedActiveWorkspaceCount,
      refreshScopedDefaultWorkspacePermissions,
    } = await import('@modules/sandbox/scopedDefaultWorkspace');
    const { registerSandboxSpi } = await import('@openliri/kernel/spi');
    const sandboxManager = SandboxManager.getInstance();

    // S1（2026-10-09）：创建默认工作区。
    // 原 `globalWorkspaceManager.create()` 全仓零调用 ⇒ `get('default')` 恒 `undefined`，
    // 端口 `hasWorkspacePermission` / `isWorkspacePermissionDenied` / `activeWorkspaceCount`
    // 恒取「工作区不存在」分支（**状态面空转**）。在此（组合根，唯一注入点）建默认工作区，
    // 使权限级别（`config.sandbox.permissionLevel` → `WorkspaceManager.getDefaultPermissions()`）
    // 真正参与判定。适配器创建**无 IO**（`LocalWorkspace` / `DockerWorkspace` 均用基类
    // `initialize()`）⇒ 启动安全；`has('default')` 守卫保证幂等。
    if (!globalWorkspaceManager.has('default')) {
      await globalWorkspaceManager.create('default', {
        workingDirectory: process.cwd(),
      });
    }
    // 多租户 P3（2026-10-21）：上面只建**宿主**那一个；已认证身份各自的默认工作区
    //（`default@<tenant>:<user>`，工作目录 = 该身份 `<scoped>/workspace`）由
    // `getScopedDefaultWorkspace()` 惰性建立 —— 下方三个读取面全部改走该入口。

    // A5-①（2026-11-05）：沙箱姿态（同步纯函数）——状态接口与启动日志**共用同一次探测**。
    const { describeSandboxPosture } =
      await import('@modules/sandbox/sandboxPosture');
    const { feature } = await import('@openliri/kernel');
    const sandboxPosture = describeSandboxPosture();
    const bashInterpreterGuard = feature('BASH_INTERPRETER_GUARD');
    // S7-a（2026-11-28）：治理层的「沙箱约束校验」是否生效（`enforceSandbox`，默认 false）。
    // 状态面如实标注，不改默认值；取值在每次读取时现取（配置可热更新）。
    const { governanceConfigManager } =
      await import('@modules/governance/managers/GovernanceConfigManager');

    await registerSandboxSpi(container, {
      // 端口输入为 `Record<string, unknown>`，SandboxManager 期望具名字段
      // （`{ command?: string; dangerouslyDisableSandbox?: boolean }`）⇒ 边界处收窄断言
      shouldUseSandbox: (input) =>
        sandboxManager.shouldUseSandbox(input as never),
      isSandboxingEnabled: () => sandboxManager.isSandboxingEnabled(),
      // 同上：端口为 `Record<string, unknown>`，实现侧为 `Partial<SandboxSettings>`
      updateSettings: (settings) =>
        sandboxManager.updateSettings(settings as never),
      // 按**请求身份**取默认工作区（本地 ⇒ 宿主 'default'；已认证 ⇒ 自己的分区实例）；
      // 缺失 ⇒ false（fail-closed）
      hasWorkspacePermission: (permission) =>
        getScopedDefaultWorkspace()?.hasPermission(permission) ?? false,
      // D-200：默认工作区缺失 ⇒ false（**放行**，保持 `handler-utils` 既有行为，
      // 与上一行的 fail-closed 方向**相反**，见端口文档）
      isWorkspacePermissionDenied: (permission) => {
        const workspace = getScopedDefaultWorkspace();
        return workspace ? !workspace.hasPermission(permission) : false;
      },
      // P1-2（2026-10-27）：改级别后刷新默认工作区权限位（消除"改完要重启"）。
      // 只改权限位数组，不重建适配器；无默认工作区 ⇒ false（不建、不报错）。
      refreshDefaultWorkspacePermissions: () =>
        refreshScopedDefaultWorkspacePermissions(),
      // D-200：`GET /v1/sandbox/status` 的读取面（最小投影，子字段原样进 JSON）
      getRuntimeStatus: () => ({
        runtimeEnabled: sandboxManager.isSandboxingEnabled(),
        settings: sandboxManager.getSettings(),
        constraints: sandboxManager.getConstraints(),
        violationCount: sandboxManager.getViolations().length,
        processStats: processRegistry.getStats(),
        resourceSummary: resourceLimitManager.getSummary(),
        // 全进程 `list().size` 会把"宿主 + 其他租户共有几个工作区"暴露给单个用户 ⇒ 按身份计数
        activeWorkspaceCount: scopedActiveWorkspaceCount(),
        // P1-1（2026-10-27）：页面据此诚实降级 —— 无隔离证据时权限级别不参与判定
        runtimeIsolation: resolveSandboxExecutionSignal().mode,
        // A5-①：把「当前受不受内核级约束」如实交给设置页（风险用语言中立编码）
        posture: {
          mode: sandboxPosture.mode,
          permissionLevel: sandboxPosture.permissionLevel,
          // P2（2026-11-07）：bash 隔离状态原因（enforced / switch-off / platform-unsupported）
          bashSandboxReason: sandboxPosture.bashSandboxReason,
          landlock: sandboxPosture.landlock,
          // S7-a：fail-open 布尔位（与 openRiskCodes 的 landlock-fail-open 同源）
          failOpen: sandboxPosture.failOpen,
          // 2026-11-26（用户裁定）：非只读命令是否真的强制写隔离（决定设置页那行文案）
          shellWriteIsolated: sandboxPosture.shellWriteIsolated,
          // 2026-11-27（A 组）：写隔离的**具体后端**（landlock / sandbox-exec / windows-low-il / none）
          shellWriteIsolation: sandboxPosture.shellWriteIsolation,
          // 2026-11-27（A 组）：能力探测细节 —— 回答"为什么没隔离"（可用性 / 原因码 / probe 结论）
          capabilities: sandboxPosture.capabilities,
          openRiskCodes: sandboxPosture.openRiskCodes,
          // A5-①：解释器命令二次确认开关（默认关）—— 让用户看到"现在到底受不受这道门保护"
          bashInterpreterGuard,
        },
        // S7-a（2026-11-28）：治理沙箱校验是否真的生效（`enforceSandbox` 默认 false）。
        // `false` ⇒ 设置页「沙箱约束」仅展示，不参与执行判定 —— 必须如实告知。
        governance: {
          sandboxEnforced: governanceConfigManager.getConfig().enforceSandbox,
        },
      }),
      // P0（2026-12-07）：Windows 控制面完整性巡检 / 自愈（按需动态导入，避免启动图增长）
      inspectIntegrity: async (options) => {
        const { inspectWindowsIntegrityPosture } =
          await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
        return inspectWindowsIntegrityPosture({
          ...(options?.cwd ? { sessionCwd: options.cwd } : {}),
          ...(options?.scan ? { scanProjectDescendants: true } : {}),
        });
      },
      repairIntegrity: async (options) => {
        const { cleanupStaleWindowsBashGrants, healWindowsIntegrityPosture } =
          await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
        if (options?.includeProjectRoot === true || options?.cwd) {
          // 先按台账清理本应用遗留的临时授权/无主 Low，再做用户确认的修复
          await cleanupStaleWindowsBashGrants();
        }
        return healWindowsIntegrityPosture({
          includeProjectRoot: options?.includeProjectRoot === true,
          ...(options?.cwd ? { sessionCwd: options.cwd } : {}),
          scanProjectDescendants:
            options?.includeProjectRoot === true || Boolean(options?.cwd),
        });
      },
    });

    // issue #7（2026-10-29）：把「本次执行是否受内核级约束」写进**启动日志**。
    // `bashEnabled` 默认 false；`failClosed` 自 2026-11-29（S7-b）起新装默认 true。
    // 此前只有文档层说明，使用者容易误读成「沙箱开了就受内核级约束」。
    // 这里只做**如实播报**，不改任何默认值与判定。
    {
      const { getLogger } =
        await import('@openliri/infra/monitoring/logs/Logger');
      const posture = sandboxPosture;
      const logger = getLogger('sandbox:posture');
      // 2026-12-26：同一进程内相同 openRisk 只告警一次，避免重复安装/路径刷屏
      const warnedOpenRisks =
        (globalThis as { __liriSandboxRiskWarned?: Set<string> })
          .__liriSandboxRiskWarned ??
        ((
          globalThis as { __liriSandboxRiskWarned?: Set<string> }
        ).__liriSandboxRiskWarned = new Set<string>());
      logger.info('沙箱姿态（本次进程）', {
        mode: posture.mode,
        permissionLevel: posture.permissionLevel,
        landlock: posture.landlock,
        // 2026-11-07（方案 §10）：bash 隔离状态（enforced / windows-enforced / switch-off …）
        bashSandboxReason: posture.bashSandboxReason,
        // 2026-11-26（用户裁定）：非只读命令是否真的强制写隔离
        shellWriteIsolated: posture.shellWriteIsolated,
        // 2026-11-27（A 组）：靠哪个后端隔离（macOS/Windows 不再看起来像"没隔离"）
        shellWriteIsolation: posture.shellWriteIsolation,
        // 2026-11-27（A 组）：能力探测细节（不可用时能直接看到原因码）
        capabilities: posture.capabilities,
      });
      for (const risk of posture.openRisks) {
        const riskKey =
          typeof risk === 'string'
            ? risk
            : (() => {
                try {
                  return JSON.stringify(risk);
                } catch {
                  // @ignore-catch — 非常规 risk 结构退化 String()
                  return String(risk);
                }
              })();
        if (warnedOpenRisks.has(riskKey)) continue;
        warnedOpenRisks.add(riskKey);
        if (
          typeof risk === 'string' &&
          risk.includes('Windows-low-IL') &&
          posture.shellWriteIsolated
        ) {
          // #2689：Windows-low-IL 写隔离已生效时不再误报为完全 fail-open，改为如实说明覆盖边界
          logger.info(
            '沙箱姿态：Windows-low-IL 写隔离生效（覆盖非只读命令写操作，不覆盖进程/网络/读）',
            { risk }
          );
          continue;
        }
        logger.warn(
          '沙箱未受内核级约束 / fail-open（按当前配置如实播报，不阻断启动）',
          {
            risk,
          }
        );
      }
    }

    // 2026-11-07（方案 §10）：Windows bash 写隔离会**临时**把可写目录的完整性标签降为 Low，
    // 正常路径在 `finally` 恢复；进程被强杀/崩溃时来不及 ⇒ 启动时按台账补一次恢复。
    // ⚠️ 刻意**不阻塞启动**：撤销临时 WRITE_OWNER 会触发整棵目录树的 ACL 传播
    //   （真机实测 15 万文件 ≈ 8s）；失败只留日志，台账保留到下次启动。
    if (process.platform === 'win32') {
      void (async () => {
        const { getLogger: getSandboxLogger } =
          await import('@openliri/infra/monitoring/logs/Logger');
        try {
          const {
            cleanupStaleWindowsSandboxTempDirs,
          } = await import('@openliri/tool-runtime/shell/windowsShellSandbox');
          const removedTemps = cleanupStaleWindowsSandboxTempDirs();
          if (removedTemps.length > 0) {
            getSandboxLogger('sandbox:posture').info(
              'windows-sandbox 临时目录清理（24h 前遗留）',
              { removed: removedTemps }
            );
          }
          const { cleanupStaleWindowsBashGrants, healWindowsIntegrityPosture } =
            await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
          const cleanup = await cleanupStaleWindowsBashGrants();
          if (cleanup.restored.length > 0 || cleanup.failures.length > 0) {
            getSandboxLogger('sandbox:posture').info(
              'bash 完整性标签清理（上次进程残留）',
              {
                restored: cleanup.restored,
                failures: cleanup.failures,
              }
            );
          }
          // P0（2026-12-07）：控制面被误留 Low 时先**自愈**应用自有目录，再巡检。
          // 项目根等非应用目录仍由用户自行处理；自愈失败只告警，不阻断启动。
          const heal = await healWindowsIntegrityPosture();
          if (
            heal.repaired.length > 0 ||
            heal.failures.length > 0 ||
            heal.skipped.length > 0
          ) {
            getSandboxLogger('sandbox:posture').info(
              'windows-integrity-heal（应用控制面）',
              {
                repaired: heal.repaired,
                skipped: heal.skipped,
                failures: heal.failures,
              }
            );
          }
          // R-04（2026-12-05）：控制面/项目根为 Low ⇒ 显式告警；授权侧 preflight 会拒绝低完整性目标
          // （fail-closed），直到自愈成功或用户修复标签。
          const posture = heal.posture;
          if (!posture.ok) {
            getSandboxLogger('sandbox:posture').warn(
              'windows-integrity-low：控制面/项目根完整性自检未通过（Low 或标签不可读），已按 fail-closed 拒绝沙箱写授权',
              {
                low: posture.low,
                unreadable: posture.unreadable,
                repair:
                  '应用已尝试自愈控制面；项目根等非应用目录请在 Medium/High 终端执行 icacls "<path>" /setintegritylevel (OI)(CI)Medium',
              }
            );
          }
        } catch (error) {
          // @ignore-catch 清理属兜底：失败不得阻断启动（台账保留，下轮重试）
          getSandboxLogger('sandbox:posture').warn(
            'bash 完整性标签清理失败（不阻断启动）',
            { error: String(error) }
          );
        }
      })().catch(() => {
        // 日志通道本身不可用 ⇒ 静默（清理属兜底，绝不阻断启动）
      });
    }

    // G4 M0-③（2026-11-12）：沙箱姿态与违规摘要**定期原子落盘**，供只读围栏进程消费。
    // 为什么落文件而不是新增端口：围栏必须在主进程卡死/被降级时仍能取证，不能经主进程 API 自证。
    // 失败不阻断启动（围栏侧按 missing / stale 处理）；读写契约见
    // `dev_docs/20261112/G4-围栏工程形态设计-20261112.md` §3。
    {
      const { startSandboxPostureSnapshotWriter } =
        await import('./sandboxPostureSnapshot');
      startSandboxPostureSnapshotWriter({
        // 每次现取：姿态随配置变化，不复用启动时的 `sandboxPosture` 快照
        read: async () => {
          const base = {
            posture: describeSandboxPosture(),
            // M0-①（2026-11-12）：违规记录不再是空面 —— 各平台拒绝点经
            // `recordSandboxViolation()` 写入；数量与最近条目均由快照派生
            violations: sandboxManager.getViolations(),
          };
          if (process.platform !== 'win32') return base;
          // R-11（2026-12-05）：把「控制面/项目根标签是否 Low」纳入围栏可见读数。
          try {
            const { inspectWindowsIntegrityPosture } =
              await import('@openliri/tool-runtime/bash/bashWindowsSandbox');
            return {
              ...base,
              windowsIntegrity: await inspectWindowsIntegrityPosture(),
            };
          } catch {
            // @ignore-catch 巡检失败不写该字段（快照仍可落盘，围栏按缺省处理）
            return base;
          }
        },
      });
    }

    markSpiRegistered('sandbox');
  }

  // ---- Hook 链 SPI（2026-10-01 D-155）----
  // cost 原直接 import `@modules/hooks`（infra -> app 倒挂），
  // 现改为经 `IHookChainPort` 解析，实现在此注册（组合根，动态导入避免静态跨层依赖）。
  {
    const { HookChainManager } = await import('@modules/hooks');
    const { registerHookChainSpi } = await import('@openliri/kernel/spi');
    const hookChainManager = HookChainManager.getInstance();
    await registerHookChainSpi(container, {
      // 端口载荷 `{ event, data, sessionId }` 与 `HookContext` 值相容，边界处收窄
      // （`HookContext` 带索引签名，端口不引 app 类型）。
      // 2026-10-01 D-168：返回值投影为 `{ blocked }`（`memory` 需要 before 阻断语义，
      // 投影 `result.before` 的"失败或阻止继续"，不把 app 侧 `HookResult` 泄进 core）。
      execute: async (hookName, payload) => {
        const result = await hookChainManager.execute(
          hookName,
          payload as never
        );
        return {
          blocked: result.before.some(
            (hookResult) =>
              !hookResult.success || hookResult.preventContinuation === true
          ),
        };
      },
    });
    markSpiRegistered('hookChain');
  }

  // ---- 知识库运维 SPI（2026-09-30 D-125；D-129 转推送模型）----
  // ⚠️ 依赖 `AiAccess` 已注册（编译经 `resolveAiAccess()` 取 `aiService`）
  {
    const { runKnowledgeCompile } =
      await import('@openliri/knowledge/KnowledgeCompiler');
    const { runKnowledgeLint } =
      await import('@openliri/knowledge/KnowledgeLinter');
    const { getDefaultDigestService } =
      await import('@openliri/knowledge/KnowledgeDigestService');
    const { registerKnowledgeSpi, resolveAiAccess } =
      await import('@openliri/kernel/spi');

    await registerKnowledgeSpi(container, {
      runCompile: async (options) => {
        // `aiService` 经 AiAccessService SPI 取得（core → core）；未注册时无 AI 能力 ⇒ 跳过编译
        const aiService = resolveAiAccess().getAiService();
        if (!aiService) return { compiled: 0, skipped: 0, errors: [] };

        const r = await runKnowledgeCompile(aiService as never, {
          force: options?.force ?? false,
          model: options?.model,
          // PR #14：域内编译（缺省 ⇒ 全局 knowledge）；此处不转发会静默退回全局
          domain: options?.domain,
        });
        return { compiled: r.compiled, skipped: r.skipped, errors: r.errors };
      },
      runLint: async () => {
        const r = await runKnowledgeLint();
        return { issues: r.issues.map((i) => ({ message: i.message })) };
      },
      buildDigest: async () => {
        const digestService = getDefaultDigestService();
        await digestService.buildDigest();
      },
    });
    // knowledge 的实现体（`KnowledgeService`）自身也会打标记 ⇒ 此处重复调用是幂等的（Set），
    // 保留是为了让「装配声明」在本文件内**可见且可被覆盖测试枚举**。
    markSpiRegistered('knowledge');
  }

  // ---- runtime 组合根端口（P37，2026-11-06）----
  // `packages/service/src/runtime` 不再直连 app：审批续跑 / Inbox 卡片回填 / PDCA 恢复
  // 经这两个注入缝取实现（同 D-128 推送模型）。未注册时消费方按「不可用」降级。
  {
    const { registerRuntimeSessionGatewayFactory } =
      await import('@openliri/service/runtime/sessionGatewayProvider');
    const { createSessionGateway } =
      await import('@modules/session/SessionGateway');
    registerRuntimeSessionGatewayFactory(() => createSessionGateway());

    const { registerRuntimeCoreApiProvider } =
      await import('@openliri/service/runtime/api/coreApiProvider');
    const { getCoreAPI } = await import('@modules/runtime/api/CoreAPIImpl');
    registerRuntimeCoreApiProvider(() => getCoreAPI());

    const { registerRuntimeTitleGeneratorFactory } =
      await import('@openliri/service/runtime/api/runtimeAgentPort');
    const { getTitleGenerator } = await import('@modules/agent');
    registerRuntimeTitleGeneratorFactory(() => getTitleGenerator());
  }
}

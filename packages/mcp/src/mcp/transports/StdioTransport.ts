/**
 * Stdio传输层
 * 基于标准输入输出与子进程通信
 *
 * 对标 hermes _kill_orphaned_mcp_children:
 *   - connect() 前清理旧进程（避免重连孤儿泄漏）
 *   - disconnect() 两阶段终止（SIGTERM → 2s 等待 → SIGKILL）
 *   - 通过 ChildProcessTracker 全局追踪活跃/孤儿进程
 */
import { spawn, type ChildProcess } from "child_process";
import type { MCPRequest, MCPResponse } from "../types";
import { MCPTransport } from "./MCPTransport";
import { getLogger } from "@openliri/infra/monitoring";
import { handleError } from "@openliri/infra/error/handleError";
import { AppError, ErrorCategory, ErrorSeverity } from "@openliri/infra/error";
import { trackProcess, untrackProcess } from "./ChildProcessTracker";
import {
  buildSafeEnv,
  stripCredentials,
  auditExplicitEnv,
} from "../MCPSecurityFilter";

const logger = getLogger("services:mcp:stdio");

/** 两阶段清理的优雅等待时间（毫秒） */
const GRACE_PERIOD_MS = 2000;

/**
 * Stdio传输层选项
 */
interface StdioTransportOptions {
  /** 命令 */
  command: string;
  /** 参数 */
  args?: string[];
  /** 工作目录（P1-4：显式传入，避免继承进程 cwd） */
  cwd?: string;
  /** 环境变量 */
  env?: Record<string, string>;
}

/**
 * Stdio传输层
 */
export class StdioTransport extends MCPTransport {
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly env: Record<string, string>;
  private process: ChildProcess | null = null;
  private stdoutBuffer: string = "";
  private pendingRequests: Map<
    string,
    { resolve: (response: MCPResponse) => void; reject: (error: Error) => void }
  > = new Map();

  constructor(options: StdioTransportOptions) {
    super();
    this.command = options.command;
    this.args = options.args || [];
    this.cwd = options.cwd;
    // P2-4：仅传递**宿主**安全基线环境变量（白名单），而非全部 process.env。
    // G-2（2026-10-12）收紧：把「宿主继承」与「显式配置」两条来源**分离**——
    //   旧实现 `{ ...buildSafeEnv(Object.keys(options.env)), ...options.env }` 把 config 键喂给
    //   buildSafeEnv，触发 `mcp:env_blocked` 告警，却又被尾部展开原样透传 ⇒ **语义自相矛盾**
    //   （声称已拦、实际放行）。现改为：宿主只取白名单基线；显式配置经 `auditExplicitEnv()`
    //   **审计后合并**（按设计放行 MCP server 自身凭据，但命中敏感名/与宿主同值会告警）。
    this.env = {
      ...buildSafeEnv(),
      ...auditExplicitEnv(options.env),
    };
  }

  /**
   * 过滤undefined值
   */
  private filterUndefined(obj: NodeJS.ProcessEnv): Record<string, string> {
    const filtered: Record<string, string> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (value !== undefined) {
        filtered[key] = value;
      }
    }
    return filtered;
  }

  /**
   * 连接
   * 先终止旧进程（防止重连孤儿泄漏），再创建新进程
   */
  override async connect(): Promise<void> {
    // 清理旧进程（对标 hermes：重连前 teardown 旧连接）
    if (this.process) {
      await this.killProcess();
    }

    // Windows 兼容：npx/npm/bun/uvx/pnpm 等是 .cmd 脚本，spawn 无法直接执行，
    // 用 cmd /c 包装（官方 modelcontextprotocol/servers README 同款做法）。
    // 仅对裸命令名（非路径、非 .exe/.cmd 结尾）包装，绝对路径可执行文件不受影响。
    const isWin = process.platform === "win32";
    const needsWinWrapper =
      isWin &&
      !this.command.includes("/") &&
      !this.command.includes("\\") &&
      !/\.(exe|cmd|bat|com)$/i.test(this.command);
    const spawnCmd = needsWinWrapper ? "cmd" : this.command;
    const spawnArgs = needsWinWrapper
      ? ["/c", this.command, ...this.args]
      : this.args;

    this.process = spawn(spawnCmd, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.cwd,
      env: this.env,
    });

    // 注册到全局进程追踪器
    const serverName = this.command + " " + (this.args || []).join(" ");
    trackProcess(this.process, serverName);

    /**
     * 2026-11-20（随机顺序 seed=2 实测）：子进程可能在请求写入途中退出 ⇒ `stdin` 触发
     * `EPIPE: broken pipe, write`，而该流**没有 error 监听** ⇒ 变成 *Unhandled error between tests*，
     * 使整个测试进程以 exit 1 结束（生产同理：写死者管道会冒出未捕获错误）。
     * EPIPE 属**预期竞态**（请求失败由下方 exit 路径统一 reject），只记 warn；
     * 其余错误仍交 `handleError` 统一处理（不掩盖真实故障）。
     */
    this.process.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPIPE") {
        logger.warn("MCP stdin 写入失败（子进程已退出，EPIPE 已忽略）");
        return;
      }
      void handleError(err, {
        module: "services:mcp:stdio",
        action: "MCP stdin 流错误",
      });
    });

    // 处理标准输出
    this.process.stdout?.on("data", (data) => {
      this.stdoutBuffer += data.toString();
      this.processOutput();
    });

    // 处理标准错误
    // P2-4: stderr 输出需脱敏，防止凭据泄露到日志
    this.process.stderr?.on("data", (data) => {
      const raw = data.toString();
      const { cleaned } = stripCredentials(raw);
      handleError(new Error(`MCP stderr: ${cleaned}`), {
        module: "services:mcp:stdio",
        action: "MCP标准错误输出",
      });
    });

    // 处理进程退出
    this.process.on("exit", (code) => {
      logger.info(`MCP process exited with code ${code}`);
      this.connected = false;
      this.process = null;

      // 拒绝所有未完成的请求
      for (const [id, { reject }] of this.pendingRequests) {
        reject(new Error(`MCP process exited`));
      }
      this.pendingRequests.clear();
    });

    await super.connect();
  }

  /**
   * 断开连接（两阶段终止）
   * Phase 1: SIGTERM（优雅退出）
   * Phase 2: 等待 2s
   * Phase 3: SIGKILL 兜底
   */
  override disconnect(): void {
    if (this.process) {
      this.killProcess();
    }
    super.disconnect();
  }

  /**
   * 终止信号已发出后，等待 exit 事件再注销追踪；仅当超时仍未退出才交给孤儿回收。
   * 不能 kill 后立刻 `untrackProcess`：Windows 上进程异步退出，`kill(0)` 探测仍成功
   * 会误报 "still alive after kill, marked orphan"，并让正常关闭走兜底回收。
   */
  private untrackAfterExit(proc: ChildProcess, fallbackMs = 1000): void {
    let untracked = false;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      untrackProcess(proc);
      return;
    }
    const finish = () => {
      if (untracked) return;
      untracked = true;
      clearTimeout(fallbackTimer);
      untrackProcess(proc);
    };
    const fallbackTimer = setTimeout(finish, fallbackMs);
    proc.once("exit", finish);
  }

  /**
   * 两阶段终止子进程
   * 对标 hermes: _kill_orphaned_mcp_children 的 kill 逻辑
   */
  private killProcess(): void {
    const proc = this.process;
    if (!proc) return;

    this.process = null;

    // 先尝试 SIGTERM
    try {
      proc.kill("SIGTERM");
    } catch (err) {
      // SIGTERM 不可用（Windows），直接强制终止
      try {
        proc.kill();
      } catch (err) {
        // 已退出
      }
      this.untrackAfterExit(proc);
      return;
    }

    // 等待后 SIGKILL 兜底
    const sigkillTimer = setTimeout(() => {
      try {
        proc.kill(0); // 探测存活
        // 仍存活 → 强制终止
        try {
          proc.kill("SIGKILL");
        } catch (err) {
          proc.kill();
        }
      } catch (err) {
        // 已退出
      }
      this.untrackAfterExit(proc);
    }, GRACE_PERIOD_MS);

    // 进程在等待期内自行退出
    proc.once("exit", () => {
      clearTimeout(sigkillTimer);
      this.untrackAfterExit(proc);
    });
  }

  /**
   * 发送请求
   */
  async send(request: MCPRequest): Promise<MCPResponse> {
    if (!this.process || !this.connected) {
      throw new AppError(
        "Not connected to MCP server",
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        "1000",
      );
    }

    return new Promise((resolve, reject) => {
      this.pendingRequests.set(request.id, { resolve, reject });

      // 发送请求
      const requestString = JSON.stringify(request) + "\n";
      this.process?.stdin?.write(requestString);
    });
  }

  /**
   * 处理输出
   */
  private processOutput(): void {
    const lines = this.stdoutBuffer.split("\n");

    for (let i = 0; i < lines.length - 1; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      try {
        const response: MCPResponse = JSON.parse(line);
        const requestId = response.id;
        const pendingRequest = this.pendingRequests.get(requestId);

        if (pendingRequest) {
          pendingRequest.resolve(response);
          this.pendingRequests.delete(requestId);
        }
      } catch (error) {
        handleError(error, {
          module: "services:mcp:stdio",
          action: "解析MCP响应失败",
        });
      }
    }

    // 保留最后一行（可能不完整）
    this.stdoutBuffer = lines[lines.length - 1];
  }
}

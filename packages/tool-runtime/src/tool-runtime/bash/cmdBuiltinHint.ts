/**
 * cmd 内置命令 → 等价命令提示（P2-2，2026-11-04）
 *
 * 背景（《运行态问题排查与修复方案》P2-2）：Windows 上模型常用 `dir /b …` 一类 **cmd 内置命令**，
 * 而 bash 工具在非 cmd shell 下没有这些内建 ⇒ 命令直接不存在。
 *
 * **只在"命令未找到"证据成立时才提示**（exit 127 / `not found` / `不是内部或外部命令` /
 * `not recognized`）——实测里 `dir /b` 也有 exit 1（路径不存在）的形态，那种情况加
 * "这是 cmd 内置命令"会误导模型，故本模块对 exit 1 不产出任何提示。
 *
 * 纯函数、无 I/O；平台可通过参数注入，便于跨平台单测。
 */

/** 常见 cmd 内置命令 → 建议（bash / PowerShell / 专用工具） */
const CMD_BUILTIN_EQUIVALENTS: Readonly<Record<string, string>> = {
  dir: 'ls（bash）/ Get-ChildItem（PowerShell）/ glob 工具（按模式列文件）',
  type: 'cat（bash）/ Get-Content（PowerShell）/ read 工具',
  copy: 'cp（bash）/ Copy-Item（PowerShell）',
  move: 'mv（bash）/ Move-Item（PowerShell）',
  ren: 'mv（bash）/ Rename-Item（PowerShell）',
  del: 'rm（bash）/ Remove-Item（PowerShell）',
  erase: 'rm（bash）/ Remove-Item（PowerShell）',
  md: 'mkdir -p（bash）/ New-Item -ItemType Directory（PowerShell）',
  rd: 'rm -r（bash）/ Remove-Item -Recurse（PowerShell）',
  cls: 'clear（bash）/ Clear-Host（PowerShell）',
  where: 'which / command -v（bash）/ Get-Command（PowerShell）',
  findstr: 'grep（bash）/ Select-String（PowerShell）/ grep 工具',
};

/** 取命令的第一个 token（去引号；空命令 ⇒ ''） */
function firstToken(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return '';
  const match = /^["']?([\w.-]+)/.exec(trimmed);
  return match ? match[1].toLowerCase() : '';
}

/**
 * 是否已有"**命令未找到**"的证据（exit 127 或各 shell 的既定文案）。
 *
 * 独立成函数的原因：提示的**误报边界**全在这里 —— 必须有"命令未找到"的硬证据，
 * 而不能把 `dir /b` 的 exit 1（路径不存在）当同一类失败（见模块头注）。
 */
export function isCommandNotFoundError(
  exitCode: number | undefined,
  rawMsg: string
): boolean {
  if (exitCode === 127) return true;
  return /command not found|not recognized|不是内部或外部命令|无法将.*识别为/i.test(
    rawMsg
  );
}

/**
 * 构造提示文本；不适用 ⇒ **空字符串**（调用方据此不追加）。
 *
 * @param command                 原始命令（`undefined` ⇒ 无提示：命令尚未解析出来）
 * @param options.platform        当前平台（默认 `process.platform`）
 * @param options.commandNotFound 是否已有"命令未找到"证据（由调用方按退出码/错误文案判定）
 */
export function buildCmdBuiltinHint(
  command: string | undefined,
  options: { platform?: NodeJS.Platform; commandNotFound: boolean }
): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || !options.commandNotFound) return '';
  const token = firstToken(command ?? '');
  const equivalent = CMD_BUILTIN_EQUIVALENTS[token];
  if (!equivalent) return '';
  return (
    `\n提示: 「${token}」是 Windows cmd 内置命令，当前 shell 下不存在。` +
    `等价写法: ${equivalent}。` +
    '若只需判断路径是否存在/列目录，优先用 glob / list 工具（不必为此调用终端）。'
  );
}

/**
 * 2026-12-06（会话 `session_mxbt7dyl9a56812e89`）：`dir -la` 这类 **POSIX 开关误用**提示。
 *
 * 真机 `dir -la` 在 cmd 下输出 `File Not Found` + exit 1，被 `pathNotFound` 判成
 * 「路径不存在」的成功结果 ⇒ 模型以为目录没有，继续换写法试探。
 * 本函数只在**单段 `dir` + `-x`/`--x`** 时给出等价写法；复合命令不猜。
 */
export function buildCmdPosixSwitchHint(command: string | undefined): string {
  const trimmed = (command ?? '').trim();
  if (!trimmed || /[|;&]/.test(trimmed)) return '';
  const tokens = trimmed.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const first = (tokens[0] ?? '')
    .replace(/^["']|["']$/g, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();
  if (first !== 'dir') return '';
  const posixSwitch = tokens
    .slice(1)
    .some((t) => /^--?[A-Za-z]/.test(t.replace(/^["']|["']$/g, '')));
  if (!posixSwitch) return '';
  return (
    '\n提示: Windows 的 dir 不使用 POSIX 开关（如 `-la`）。' +
    '列全部文件用 `dir /a`（或 `dir /b`），PowerShell 用 `Get-ChildItem -Force`；' +
    '若只是想列目录，优先用 glob 工具。'
  );
}

// ─── 反方向：POSIX 命令用在 Windows cmd 上（2026-11-24，会话 session_mwurduuh1b0b38db30） ───

/**
 * POSIX 常用命令 → cmd 等价写法。
 *
 * 背景：真机会话里模型在 Windows 上写了 `pwd`（seq=180）与 `… | head -3`（seq=143），
 * 报 `'pwd' is not recognized as an internal or external command` / `'head' is not recognized…`，
 * 两条都白跑一轮。既有 `cmdBuiltinHint` 只覆盖**反方向**（bash 里写 cmd 内置命令），
 * 且只认 `dir` 等 cmd 名字 ⇒ 这类失败没有任何出路信息。
 */
const POSIX_ON_CMD_EQUIVALENTS: Readonly<Record<string, string>> = {
  pwd: 'cd（不带参数即显示当前目录）',
  ls: 'dir',
  cat: 'type',
  head: 'powershell -Command "Get-Content <file> -TotalCount <n>"',
  tail: 'powershell -Command "Get-Content <file> -Tail <n>"',
  grep: 'findstr（或直接用 grep 工具）',
  which: 'where',
  rm: 'del（删目录用 rmdir /s /q）',
  cp: 'copy',
  mv: 'move',
  mkdir: 'mkdir（cmd 会自动逐级创建）',
  clear: 'cls',
  env: 'set',
  ps: 'tasklist',
  kill: 'taskkill /PID <pid>',
  // 2026-12-06（真机 `session_mxaxhbevc6e723c708`）：`wc -l` 在 Windows 上不存在，
  // 旧表未覆盖 ⇒ 模型没有出路信息，只能再试一轮。
  wc: 'powershell -Command "(Get-Content <file> | Measure-Object -Line).Lines"',
  uniq: 'powershell -Command "Get-Content <file> | Get-Unique"',
  sed: "powershell -Command \"Get-Content <file> -Replace '<old>', '<new>'\"",
  awk: 'powershell -Command "Get-Content <file> | ForEach-Object { … }"',
  xargs: 'powershell -Command "… | ForEach-Object { … }"',
  tee: 'powershell -Command "… | Tee-Object -FilePath <file>"',
};

/**
 * cmd.exe 专属的"命令未找到"文案。
 *
 * ⚠️ 刻意**不**复用 `isCommandNotFoundError`：它也匹配 POSIX shell 的 `command not found`
 * —— 那种场景给 cmd 等价写法是错的方向（模型在 bash 里）。这里只认 cmd 的两句原文。
 */
const CMD_SHELL_NOT_FOUND_RE =
  /not recognized as an internal or external command|不是内部或外部命令/i;

/**
 * 取"真正没找到"的那个词：从 cmd 报错原文里取（`'head' is not recognized …`），
 * 取不到再回落命令首 token。
 *
 * 为什么不能只看首 token：真机形态是 `cd X && … | head -3` —— 失败的是**管道末段**的
 * `head`，首 token 是 `cd`，只按首 token 查表会漏掉提示。
 *
 * 为什么不用"消息里第一个引号词"：命令本身可能带引号路径（`cd /d "E:\…"`），
 * 会先命中路径片段。这里只认**紧邻"未找到"文案**的那个词。
 */
const CMD_OFFENDING_EN =
  /['"`“‘]([A-Za-z][\w.-]*)['"`”’]\s+is not recognized as an internal or external command/i;
const CMD_OFFENDING_ZH = /['"`“‘]([A-Za-z][\w.-]*)['"`”’]\s*不是内部或外部命令/;

function offendingToken(command: string | undefined, message: string): string {
  const m = CMD_OFFENDING_EN.exec(message) ?? CMD_OFFENDING_ZH.exec(message);
  if (m) return m[1].toLowerCase();
  return firstToken(command ?? '');
}

/**
 * 按管道/串联符切段，但**跳过引号内**的分隔符（2026-12-14，会话 `session_mxmvk5wz36185d0a62`）。
 *
 * 背景：`python -c "import docx; ps=[p.text.strip() for p in d.paragraphs]; …"` 里的 `;`
 * 被按"命令分隔符"切开，段首 `ps` 命中 POSIX 等价表 ⇒ 命令**根本没 spawn** 就被判
 * `env_unavailable` 并注入一次 steering（模型因此改去写临时脚本，触发串行审批）。
 * 引号内的 `;` / `|` / `&` 是**参数内容**，不是命令边界。
 */
export function splitCommandSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      current += ch;
      // 引号内的反斜杠转义（如 python 代码里的 `\"`）不结束当前引号
      if (ch === '\\' && i + 1 < command.length) {
        current += command[++i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '&') {
      // `||` / `&&` 是同一个分隔符，吞掉第二个字符（对切段结果无影响，仅为可读）
      if (
        (ch === '|' && command[i + 1] === '|') ||
        (ch === '&' && command[i + 1] === '&')
      ) {
        i++;
      }
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

/**
 * **执行前预检**：win32 下命令是否使用了 cmd 不存在的 POSIX 工具。
 *
 * 2026-12-08（真机 `session_mxene16h360a2fef4b`）：`bun test | tail -40` 连续失败 3 次，
 * 事后提示虽给了等价写法，但已经白跑一轮。这里按管道/串联段首 token 预检，
 * 让调用方**不 spawn** 直接返回等价写法。
 *
 * @returns 首个命中的 token 与等价写法；不适用 ⇒ `null`
 */
export function findUnavailablePosixOnCmd(
  command: string | undefined,
  platform: NodeJS.Platform = process.platform
): { token: string; equivalent: string } | null {
  if (platform !== 'win32') return null;
  const segments = splitCommandSegments(command ?? '');
  for (const segment of segments) {
    const token = firstToken(segment);
    if (!token) continue;
    // `mkdir` 是 cmd 自带命令（且支持逐级创建）；不能预检拦截
    if (token === 'mkdir') continue;
    const equivalent = POSIX_ON_CMD_EQUIVALENTS[token];
    if (equivalent) return { token, equivalent };
  }
  return null;
}

/**
 * P1-4（2026-12-08）：`npx` 在本仓会触发 npm 依赖解析并命中 overrides 冲突
 * （`EOVERRIDE`），真机 `session_mxene16h360a2fef4b` seq585 因此白跑一轮。
 * 只在**失败报文确含 EOVERRIDE** 时给出可照抄的替代（不按命令名误伤正常的 npx）。
 */
export function buildNpxOverrideHint(
  command: string | undefined,
  message: string
): string {
  if (!/\bnpx\b/i.test(command ?? '')) return '';
  if (
    !/EOVERRIDE|Override for .* conflicts with direct dependency/i.test(message)
  )
    return '';
  return (
    '\n提示: 本仓使用 bun 管理依赖；`npx` 走 npm 解析会命中 overrides 冲突（EOVERRIDE）。' +
    '请改用 `bunx <cli>` 或仓库脚本（如 `bun run --cwd client test`），不要用 npx。'
  );
}

/**
 * R4（2026-12-08）：**全量测试**失败时的收敛提示。
 *
 * 真机 `session_mxene16h360a2fef4b`：同一轮里跑了 3 次全量 `bun test`（再管道过滤），
 * 既慢又掩盖失败文件。只在"无路径参数的全量测试 + 非零退出"时提示先跑定向用例。
 */
export function buildFullSuiteTestHint(
  command: string | undefined,
  exitCode: number | undefined
): string {
  if (exitCode === undefined || exitCode === 0) return '';
  const normalized = (command ?? '').trim().replace(/\s+/g, ' ');
  if (
    !/^(?:.*?&&\s*)?(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?test(?:\s+2>&1)?(?:\s*\|.*)?$/i.test(
      normalized
    )
  ) {
    return '';
  }
  return (
    '\n提示: 这是**全量测试**。先跑失败文件的定向用例（如 `bun test <path>`）定位，' +
    '再跑全量；避免同一轮反复全量。'
  );
}

/**
 * R7（2026-12-08）：**客户端测试入口**提示。
 *
 * 真机 `session_mxene16h360a2fef4b`：`npx vitest` 命中 npm overrides（EOVERRIDE），
 * 随后 `.\node_modules\.bin\vitest.cmd` 又不存在 ⇒ 客户端测试一次都没跑成。
 * 只在命令**引用 `node_modules/.bin` 且确实失败**时提示改用仓库脚本（不误伤正常路径）。
 */
export function buildClientTestEntryHint(
  command: string | undefined,
  message: string
): string {
  if (!/node_modules[\\/]\.bin/i.test(command ?? '')) return '';
  if (
    !/不是内部或外部命令|not recognized|ENOENT|no such file|无法将.*识别/i.test(
      message
    )
  ) {
    return '';
  }
  return (
    '\n提示: 不要手拼 `node_modules/.bin` 路径；客户端测试用仓库脚本' +
    ' `bun run --cwd client test`（vitest），依赖由 bun 管理。'
  );
}

/**
 * 构造「POSIX 命令写在 cmd 上」的提示；不适用 ⇒ 空字符串。
 *
 * @param command 原始命令（报错原文取不到 token 时的回落来源）
 * @param options.platform 当前平台（默认 `process.platform`）
 * @param options.message 命令失败原文（必须含 **cmd 专属**"未找到"文案才提示）
 */
export function buildPosixOnCmdHint(
  command: string | undefined,
  options: { platform?: NodeJS.Platform; message: string }
): string {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return '';
  if (!CMD_SHELL_NOT_FOUND_RE.test(options.message)) return '';
  const token = offendingToken(command, options.message);
  const equivalent = POSIX_ON_CMD_EQUIVALENTS[token];
  if (!equivalent) return '';
  return (
    `\n提示: 当前 shell 是 Windows cmd.exe，没有「${token}」。等价写法: ${equivalent}。` +
    '需要 POSIX 语法时可用 `powershell -Command "…"`；按名字找文件优先用 glob 工具。'
  );
}

/**
 * PowerShell cmdlet 误用在 bash（Windows 实为 cmd.exe）上的识别（#1840）。
 *
 * 这类失败不是“环境缺依赖”，而是用错 shell；应归 `tool_error` 并引导改用
 * `powershell` 工具，而不是输出“bash 依赖的运行环境不可用”。
 */
const POWERSHELL_CMDLET_RE =
  /^(?:Get|Set|New|Remove|Add|Select|Where|ForEach|Sort|Group|Measure|Format|Out|Write|Start|Stop|Test|Invoke|ConvertTo|ConvertFrom|Import|Export|Copy|Move|Rename|Clear|Join|Split|Tee|Read|Resolve|Update|Wait|Watch|Show|Hide|Enable|Disable|Register|Unregister|Restart|Resume|Suspend|Enter|Exit|Push|Pop|Debug|Trace|Compare|Expand|Compress|Find|Search)-[A-Za-z][\w-]*$/i;

export function findPowerShellCmdletOnCmd(
  command: string | undefined,
  message = ''
): string | null {
  const token = offendingToken(command, message);
  if (POWERSHELL_CMDLET_RE.test(token)) return token;
  for (const segment of splitCommandSegments(command ?? '')) {
    const segToken = firstToken(segment);
    if (POWERSHELL_CMDLET_RE.test(segToken)) return segToken;
  }
  return null;
}

export function buildPowerShellCmdletOnCmdHint(
  command: string | undefined,
  message = ''
): string {
  const token = findPowerShellCmdletOnCmd(command, message);
  if (!token) return '';
  return (
    `\n提示: 「${token}」是 PowerShell cmdlet，但当前 bash 工具在 Windows 上实际由 cmd.exe 执行。` +
    '请改用 `powershell` 工具执行该命令，或改用 cmd/POSIX 等价写法（如 findstr / Select-String 对应场景）。'
  );
}

export function buildUnknownCommandOnCmdHint(params: {
  command: string | undefined;
  message?: string;
}): string {
  const token = offendingToken(params.command, params.message ?? '');
  return (
    `\n提示: 当前 shell 是 Windows cmd.exe，没有「${token}」；请检查命令拼写，` +
    '或确认是否需要改用 `powershell` 工具 / 专用文件工具。'
  );
}

// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `@openliri/tool-session` 公共出口 —— 会话与协作域。
 *
 * - `sessions` / `sessions_yield`：会话列举与让出；
 * - `send_message` / `broadcast` / `channel`：消息与通道；
 * - `team_create` / `team_delete` / `list_peers`：团队协作；
 * - `tungsten`：终端会话管理。
 *
 * 注册动作（`builtinToolRegistry`）仍在 app：本包只提供工具实现。
 */

export { SessionsTool } from './SessionsTool/SessionsTool';
export {
  SessionsYieldTool,
  buildYieldResult,
} from './SessionsYieldTool/SessionsYieldTool';
export { SendMessageTool } from './SendMessageTool/SendMessageTool';
export { BroadcastTool } from './BroadcastTool/BroadcastTool';
export { ChannelTool } from './ChannelTool/ChannelTool';
export { TeamCreateTool } from './TeamCreateTool/TeamCreateTool';
export { TeamCreateOutputSchema } from './TeamCreateTool/schemas';
export { TeamDeleteTool } from './TeamDeleteTool/TeamDeleteTool';
export { TeamDeleteOutputSchema } from './TeamDeleteTool/schemas';
export { ListPeersTool } from './ListPeersTool/ListPeersTool';
export { ListPeersOutputSchema } from './ListPeersTool/schemas';
export { TungstenTool } from './TungstenTool/TungstenTool';
// 2026-12-09 工具层拆包扫尾（P1）：交互类工具下沉
export * from './AskUserQuestionTool/AskUserQuestionTool';
export * from './ClipboardTool/ClipboardTool';
// 2026-12-09 工具层拆包扫尾（P3）：会话摘要 / 保存工具下沉
export { BriefTool, type BriefToolInput } from './BriefTool/BriefTool';
export {
  SaveConversationTool,
  type SaveConversationInput,
} from './SaveConversationTool/SaveConversationTool';
export {
  loadSessionMessages,
  toSessionMessages,
  setSessionMessagesReader,
  type SessionMessagesReader,
  type CoreSessionMessage,
} from './sessionMessageSource';

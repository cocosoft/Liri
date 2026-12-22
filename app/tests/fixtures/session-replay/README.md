# Session Replay Fixtures

会话模块回归语料（P0-2，2026-12-21），供 `app/tests/chat/sessionReplayCorpus.test.ts` 与
`session:doctor` 回放诊断使用。

## 口径

- 全部为**合成/脱敏**最小事件流，不含真实用户正文、路径、审批参数或密钥；
- 每个 `.jsonl` 行是一个 `LiriEvent`（`@modules/session/types/events`）；
- `sessionId` 使用 `session_fixture_*` 前缀，`seq` 从 1 单调递增；
- 期望诊断码登记在测试文件 `FIXTURE_EXPECTATIONS` 中；新增/修改 fixture 必须同步登记。

## 覆盖场景

| 文件 | 场景 | 期望诊断码 |
|---|---|---|
| `approval-resume.jsonl` | 审批批准后同一回合续跑并真正收口 | 无 |
| `approval-expiry.jsonl` | 审批 TTL 过期：写 expired 后补 turn/end 收口 | 无 |
| `disconnect-resume.jsonl` | 断线后 request 中止并重发成功，回合正常收口 | 无 |
| `switch-session-async-return.jsonl` | 切会话后旧异步回调提前开启新 turn 导致的回合重叠（缺陷样本） | `TURN_OVERLAP` |
| `compaction-non-monotonic.jsonl` | 压缩 `done` 但 `afterTokens >= beforeTokens`（缺陷样本） | `COMPACTION_NON_MONOTONIC` |
| `crash-recovery.jsonl` | 进程在 `turn/start` 后崩溃、未写 `turn/end`（缺陷样本） | `TURN_UNCLOSED` |

> 说明：前端 `switch-session-async-return` 的迟到回调竞态在事件日志只能体现为回合重叠缺陷样本；
> 客户端真实竞态由 P3-1（Session Scope 守卫）与 P4-1 故障注入测试覆盖。

## 更新规则

1. 修改 fixture 必须说明来源场景，保持脱敏，不引入真实用户数据；
2. 若某条生产缺陷已修复，应同步更新对应 fixture 以体现**期望的合法事件序列**，并保留缺陷样本的测试断言；
3. 不得为了让测试通过而删除已知违规断言；如确需调整，须在测试 PR/提交说明中给出原因。

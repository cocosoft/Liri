# 工具治理矩阵（自动生成）

> 由 `bun run gen:tool-governance` 生成，**请勿手改**。规范见 `.trae/specs/tool-security-governance-plan.md`。
> 实测工具 **114** 个 · pass 114 · accepted-gap 0 · gap 0

## shell（5）

| 工具 | effects | sandbox | risk（声明 / 派生 / 来源） | 只读 | 上限 | 指纹 | 自定义权限 | verdict |
|---|---|---|---|---|---|---|---|---|
| `bash` | external | execution | — / shell / derived:sandboxLevel | no | 30000 | — | — | pass |
| `code_run` | external | execution | — / shell / derived:sandboxLevel | no | 100000 | — | — | pass |
| `powershell` | external | execution | — / shell / derived:sandboxLevel | no | 30000 | — | — | pass |
| `repl` | local | execution | shell / shell / declared:static | no | 10000 | — | yes | pass |
| `skill_run` | external | execution | — / shell / derived:sandboxLevel | no | 100000 | — | — | pass |

## external（13）

| 工具 | effects | sandbox | risk（声明 / 派生 / 来源） | 只读 | 上限 | 指纹 | 自定义权限 | verdict |
|---|---|---|---|---|---|---|---|---|
| `broadcast` | external | none | — / external / derived:effects | no | — | — | — | pass |
| `browser` | external | none | external / external / declared:dynamic | no | 100000 | — | yes | pass |
| `browser_vision` | external | none | external / external / declared:static | no | — | — | yes | pass |
| `camera` | local | none | external / external / declared:dynamic | no | — | — | yes | pass |
| `channel` | external | none | — / external / derived:effects | no | — | — | — | pass |
| `computer_use` | external | none | external / external / declared:dynamic | no | — | — | — | pass |
| `mcp_auth` | external | none | — / external / derived:effects | no | — | — | — | pass |
| `mcp_tool` | external | none | external / external / declared:static | no | — | — | yes | pass |
| `send_message` | external | none | — / external / derived:effects | no | — | — | — | pass |
| `team_create` | external | none | — / external / derived:effects | no | 100000 | — | — | pass |
| `team_delete` | external | none | — / external / derived:effects | no | 100000 | — | — | pass |
| `mail:send` | external | none | external / external / declared:module | no | — | — | — | pass |
| `office:workflow` | external | none | external / external / declared:module | no | — | — | — | pass |

## write（59）

| 工具 | effects | sandbox | risk（声明 / 派生 / 来源） | 只读 | 上限 | 指纹 | 自定义权限 | verdict |
|---|---|---|---|---|---|---|---|---|
| `agent` | external | none | write / write / declared:static | no | — | — | yes | pass |
| `brief` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `canvas` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `clipboard` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `config` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `context_compact` | local | none | — / write / derived:effects | no | 2000 | — | — | pass |
| `create_project` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `doc_generate` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `file_delete` | local | file-io | — / write / derived:effects | no | 4000 | yes | — | pass |
| `file_edit` | local | file-io | — / write / derived:effects | no | — | yes | — | pass |
| `file_write` | local | file-io | — / write / derived:effects | no | 10000 | yes | — | pass |
| `image` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `image_generate` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `image_svg_generate` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `kanban` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `knowledge_delete` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `knowledge_export` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `knowledge_import` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `knowledge_restore` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `knowledge_save` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `knowledge_write` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `lsp` | local | none | write / write / declared:static | no | 10000 | — | yes | pass |
| `monitor` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `music` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `notebook` | local | execution | write / write / declared:dynamic | no | 10000 | — | yes | pass |
| `plan` | local | none | write / write / declared:dynamic | no | 100000 | — | — | pass |
| `save_conversation` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `sessions` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `sessions_yield` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `skill` | local(op) | none | write / write / declared:dynamic | no | — | — | — | pass |
| `sleep` | none | none | write / write / declared:dynamic | no | — | — | — | pass |
| `task_stop` | local | none | — / write / derived:effects | no | 10000 | — | — | pass |
| `todo_write` | local | none | — / write / derived:effects | no | 10000 | — | — | pass |
| `tts` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `tungsten` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `vfs` | local(op) | none | write / write / declared:dynamic | no | — | — | — | pass |
| `video` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `video_generate` | local | none | — / write / derived:effects | no | — | — | — | pass |
| `voice_input` | local | none | write / write / declared:static | no | — | — | yes | pass |
| `worktree` | local | none | write / write / declared:dynamic | no | — | — | — | pass |
| `write_project_file` | local | file-io | write / write / declared:static | no | — | — | yes | pass |
| `calendar:add` | local | none | write / write / declared:module | no | — | — | — | pass |
| `calendar:delete` | local | none | write / write / declared:module | no | — | — | — | pass |
| `calendar:update` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_delete` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_deleteBatch` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_adjust` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_convert` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_crop` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_resize` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_rotate` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_image_watermark` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_qr_generate` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_video_compress` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_video_extract_audio` | local | none | write / write / declared:module | no | — | — | — | pass |
| `media_video_extract_thumbnail` | local | none | write / write / declared:module | no | — | — | — | pass |
| `office:doc-pipeline` | local | none | write / write / declared:module | no | — | — | — | pass |
| `office:edit` | local | none | write / write / declared:module | no | — | — | — | pass |
| `workflow:run-template` | local | none | write / write / declared:dynamic | no | — | — | — | pass |

## read（36）

| 工具 | effects | sandbox | risk（声明 / 派生 / 来源） | 只读 | 上限 | 指纹 | 自定义权限 | verdict |
|---|---|---|---|---|---|---|---|---|
| `agents_list` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `audio_play` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `code_analysis` | none | none | read / read / declared:static | yes | — | — | yes | pass |
| `cron` | local(op) | none | read / read / declared:dynamic | yes | — | — | — | pass |
| `distill_repro` | local | none | read / read / declared:static | yes | — | — | yes | pass |
| `file_convert` | local(target_format) | none | read / read / declared:dynamic | yes | — | — | — | pass |
| `file_read` | none | none | — / read / derived:effects | yes | 50000 | — | — | pass |
| `glob` | none | none | — / read / derived:effects | yes | — | — | yes | pass |
| `grep` | none | none | — / read / derived:effects | yes | — | — | yes | pass |
| `http_probe` | none | none | read / read / declared:dynamic | yes | — | — | — | pass |
| `image_analysis` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `image_display` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `knowledge_search` | none | none | read / read / declared:static | yes | — | — | yes | pass |
| `knowledge_snapshots` | none | none | read / read / declared:static | yes | — | — | yes | pass |
| `list_peers` | none | none | — / read / derived:effects | yes | 100000 | — | — | pass |
| `mcp_resource` | none | none | — / read / derived:effects | yes | 100000 | — | — | pass |
| `pdf` | local | none | read / read / declared:dynamic | yes | — | — | — | pass |
| `read_project_file` | none | none | read / read / declared:static | yes | — | — | yes | pass |
| `recall_memory` | none | none | read / read / declared:static | yes | — | — | yes | pass |
| `task_list` | local(op) | none | read / read / declared:dynamic | yes | — | — | — | pass |
| `task_output` | none | none | — / read / derived:effects | yes | 100000 | — | — | pass |
| `tool_search` | none | none | — / read / derived:effects | yes | 100000 | — | — | pass |
| `trace_recording` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `video_analysis` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `video_display` | none | none | — / read / derived:effects | yes | — | — | — | pass |
| `web_fetch` | none | none | read / read / declared:dynamic | yes | 500000 | — | — | pass |
| `web_search` | none | none | — / read / derived:effects | yes | 100000 | — | — | pass |
| `calendar:list` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `doc_inspect` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `document_render` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `get_tool_result` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `list_tool_calls` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `media_info` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `media_pdf_extract` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `media_qr_decode` | none | none | read / read / declared:module | yes | — | — | — | pass |
| `session_lookup` | none | none | read / read / declared:module | yes | — | — | — | pass |

## discuss（1）

| 工具 | effects | sandbox | risk（声明 / 派生 / 来源） | 只读 | 上限 | 指纹 | 自定义权限 | verdict |
|---|---|---|---|---|---|---|---|---|
| `ask_user_question` | external | none | discuss / discuss / declared:static | yes | — | — | — | pass |


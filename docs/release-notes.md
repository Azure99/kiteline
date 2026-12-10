# 发布说明

## 未发布

### CLI 脚本升级

升级旧脚本时，本机 `terminal new` 改为 `terminal create`，`terminal end SESSION_ID` 改为 `terminal end --workspace W --session S`。本机列表和错误与远程 CLI 共用可读文本及 `--json` 信封，替换原来的 Tab 分隔列表和 `code: message` 错误。删除 `inspect`、`wait --record-id` 和 `snapshot --if-changed`，分别使用 workspace/terminal list、根状态等待，以及 snapshot 或 `wait --mode change`。不保留别名或旧输出格式。远程 send/end 要求显式 `--session`。

原先依赖 `terminal wait` 默认安静等待的脚本应改写为 `terminal wait --mode quiet`。续等命令从 `result.verification` 移到信封顶层 `verification`；`create --wait` 的会话 ID 提前写到 stderr，解析 JSON 时不要合并两条输出流。当前等待与结果规则见[参考](guide/reference.md#终端与工作区)。

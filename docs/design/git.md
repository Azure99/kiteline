# Git

本文说明 Git 工具的机制和必须保持的不变量。agent 调用设备上的原生 Git（最低版本由 `packages/agent/src/prerequisites.ts` 的 `gitRequirement` 检查）。界面操作见[使用工作台](../guide/usage.md#暂存提交和丢弃修改)，限额数值见[限额](../guide/reference.md#限额)。

## 仓库发现

### 扫描

- `repos.discover`（`packages/agent/src/git/repos.ts`）从工作区根目录开始深度优先遍历。目录下存在 `.git`（目录或 gitfile），或同时存在 `HEAD` 文件和 `objects` 目录（裸仓库）时，agent 用 `git rev-parse` 取得 `--show-toplevel`、`--git-dir` 和 `--git-common-dir`。
- 找到仓库后继续向下遍历，嵌套仓库、已初始化的子模块和工作区内的 linked worktree 都作为独立仓库发现。遍历跳过 `.git` 本身；大小写不同的 `.git` 变体只有与 `.git` 是同一对象时才跳过。
- 扫描不进入符号链接。为减少反复扫描依赖目录的开销，扫描跳过名为 `node_modules` 的子目录。其他被 Git 忽略的目录仍可能包含工作树，因此扫描不使用 ignore 规则。
- 仓库根目录在工作区之外时不被采用。工作区是外部仓库的子目录时，父仓库不会成为操作对象；linked worktree 只有位于工作区内才会被发现，它的 gitDir 和 commonDir 可以在工作区外。
- 无法读取的目录、无效的 gitfile 和名称不是 UTF-8 的目录作为 `issues` 单独返回，扫描继续。
- 裸仓库标记为 `available: false`，不进入其子目录，对它的读写返回 `unsupported`。
- 每次扫描受目录数 `discoveryDirectories`、时长 `discoverySlice` 和结果大小 `resultBytes` 限制，常量在 `packages/agent/src/limits.ts`。本文的“结果上限”都指 `resultBytes`。未完成时返回 `scanCursor`，下一次调用从同一位置继续。只有 `complete` 为 true 才表示扫描完成。首次扫描会读完所有页，保留同轮各页的问题，从首页重建时清除前轮问题。
- 扫描和[变化监听](files.md#变化监听)各自独立。监听名单可能来自另一个页面，也可能早于或晚于扫描请求到达。切换工作区时，原页面按[分页与游标](files.md#分页与游标)的规则取消读取并归还游标。游标过期时 agent 返回 `conflict`，浏览器从根目录重新扫描。
- 当前工作区的 Git 状态对象持有发现结果和按仓库的变化列表，离开工作区时销毁；Git 面板和 diff 通过它安排先发现后读取。页面内存按工作区保留最近一次完整发现（不含游标），连同事件连接代次和设备的连接时间。回到工作区且只显示文件树时，两项身份均未变化才采用；未完成的新扫描不替换此前完整结果。设备离线后不再采用保留结果；页面刷新、退出登录会清除页面内存。发现快照失效时，状态对象同步禁用依赖读取；重新接纳对应仓库后才启用，不等待 React 重新渲染。普通重扫和单次失败保留当前有效的仓库确认；部分页暂未再次出现不等于仓库消失，扫描完成后才撤销本轮未找到的仓库。离线保留旧列表供展示。
- 发现时机归 [`use-repos.ts`](../../packages/web/src/git/use-repos.ts)，页面首连规则见[读取控制器](protocol.md#websocket-连接)。
- 文件树和 Git 面板订阅所选仓库的同一份状态；文件树只采用完整一页结果，投影规则见 [`file-tree-status.ts`](../../packages/web/src/git/file-tree-status.ts)。自动触发的启动时刻由读取所有者安排，手动、翻页、写后和恢复的补读继续立即运行。

### 仓库身份与路径

- `repoId = SHA-256(rootPath, gitDir, commonDir, 三者的 dev 和 ino)`。每个工作树有自己的 repoId，linked worktree 不与主工作树合并。
- agent 只接受自己发现过、且仍属于设备配置中某个工作区的 repoId，其他返回 `not_found`。每次读写前，agent 按请求指定的工作区重新解析仓库。身份不同返回 `conflict`，仓库已不可用返回 `not_found`。目录被移动或 gitfile 损坏后，旧 repoId 不会指向新位置。
- 同一仓库在不同工作区的相对路径可能不同。agent 按工作区登记仓库，离开后仍保留登记，供同一连接上的页面复用。完整重扫只替换该工作区的登记。删除工作区会清除它的登记并关闭其扫描游标。设备控制连接中断时清空全部登记和游标。
- Git 条目的 `path` 和 `oldPath` 相对仓库根目录，文件工具的路径相对工作区根目录。浏览器打开文件时用 `Repo.path` 拼接，例如仓库 `services/api` 中的 `src/app.ts` 在文件工具中是 `services/api/src/app.ts`。

### Git 进程

- 所有 Git 命令用 argv 启动，不经过 Shell。
- 从 agent 的环境中[移除](../../packages/agent/src/git/process.ts)会改变仓库定位、索引或路径匹配的变量，再设置 `GIT_TERMINAL_PROMPT=0`。用户的 Git 配置、身份、凭据、SSH、hooks 和签名保持不变。
- 读命令不顺带刷新 index，避免自己的读取触发变化事件。
- 一次性读取的 stdout 超限时停止进程，默认返回 `limit_exceeded`，显式允许截断的 diff 返回前缀；写命令超限只保留前缀，继续执行。流式解析的命令逐条处理，单条记录不超过结果上限。
- [路径参数](../../packages/agent/src/git/format.ts)从仓库根目录按字面匹配。暂存和单文件差异还需避免把路径当成目录前缀，匹配到它的子项。

## 状态与分页

### 读取

- `git.status` 每次都完整读取机器格式的 Git status 并流式解析到结束（`packages/agent/src/git/status.ts`）：统计全仓库的 `totalCount`、`stagedCount` 和 `hasConflicts`，只保留从 `offset` 开始的一页（最多 `listPageEntries` 项，且不超过结果上限）。rename 的两个路径、同时有暂存和工作树变化的条目都只算一项。
- 每个条目包含 index 和工作树两侧的状态与类型（类型由 porcelain 的 mode 得出）、冲突各 stage 的类型和子模块状态，字段见 `packages/shared/src/protocol/index.ts`。
- 路径不是合法 UTF-8 的条目返回 `pathError`（`\xNN` 转义的诊断名），不返回 `path`，不能被选中，也不能跳转到文件工具；它仍参与计数、冲突判断和 token。rename 或 copy 任一端无效时整条无效。合法的 U+FFFD 字符是普通路径。
- 结果还包括 HEAD 身份（`symbolicRef` 和 `oid`；未提交过时 `oid` 为 null，detached 时 `symbolicRef` 为 null）、upstream、ahead 和 behind，以及[进行中的操作](#冲突与进行中的操作)。
- `nextOffset` 始终指向实际返回条目之后，`truncated` 由是否存在 `nextOffset` 决定。

### token

- [索引摘要](../../packages/agent/src/git/status.ts)包含仓库身份、HEAD、暂存内容和冲突各阶段的版本。它和当前列表必须取自同一次 `git status --porcelain=v2` 输出，否则外部 Git 改写索引时，列表可能与要提交的内容不符。工作树变化或按相同内容重建 index 都不改变摘要。
- `listToken` 在索引摘要基础上包含完整 status 的摘要，ahead 或 behind 的变化也会改变它。
- 提交用的 `indexToken` 在索引摘要基础上还核对[原生提交标记](../../packages/agent/src/git/in-progress.ts)。合并的父提交和 cherry-pick 的作者可能由 rebase 内层操作决定。reftable 仓库也可能没有对应的标记文件。因此手动提交独立于操作栏的识别结果核对来源。存在冲突或无法读取这些标记时，status 保留列表但不返回 indexToken。

### 翻页

- 首次读取和刷新不带 token。翻页时浏览器带上当前的 `listToken` 作为 `expectedListToken`；不一致时 agent 返回 `conflict`，浏览器在当前 offset 不带 token 重新读取，不拼接两次读取的结果。
- 刷新在当前 offset 重新读取，列表可以重排；offset 超出总数时浏览器回退到已访问过的较小 offset，没有则回到 0。
- 每页都带全仓库的计数，[提交令牌](#token)覆盖整个仓库，提交范围与当前页显示了哪些条目无关。

## Diff 与历史

### 比较来源与清单

`git.diffFiles` 分页列出一次审阅的文件，`git.diff` 按清单项取正文。两者共用 [GitDiffSource](../../packages/shared/src/protocol/index.ts)。

- `worktree` 比较 index 与磁盘，`staged` 比较 HEAD 与 index。这两份清单和 Git 面板共用状态读取，按仓库配置区分改名与分别列出的删除、新增。复制项只审阅目标文件的完整新增内容，源文件的修改单列。尚无提交时，暂存项全部显示为新增。冲突由 Git 面板单独处理。
- `commit` 比较所选父提交与该提交。根提交与空树比较，合并提交必须指定实际父提交。
- `compare` 从固定的起点提交比到另一个提交或当前工作树。比到工作树时给出已提交、暂存和未暂存内容合在一起的净变化，另列未跟踪项。分支名按[分支对比](#分支对比)解析。

翻页带上上一页的 `listToken`。仓库、比较来源、清单或对应提交发生变化时，设备返回 `conflict`，浏览器从第一页重读。暂存清单用索引条目和 HEAD 核对整份清单，单独修改工作树内容不影响续页。未暂存清单按实际列出的变化、索引版本和工作树模式核对，不受上游跟踪信息变化影响。文件数和单项上限覆盖整份清单，`nextOffset` 按实际返回项数推进。增删行数来自完整的 Git numstat，保留纯改名或权限变化时的零值，二进制不返回行数。已暂存页、未暂存页和比较中的未跟踪项按文件读取正文时才计算统计，避免每次保存都重读所有文件的内容。

### 正文和审阅中的变化

- 浏览器用同一来源、状态和路径取正文，改名需传新旧路径。跟踪项使用精确到文件的 pathspec。已暂存删除和同名未跟踪替代文件可以同时出现，`D` 和 `?` 分开读取。未跟踪项需仍未跟踪且未忽略，普通文件和符号链接的内容按新增处理。嵌套仓库目录和指向目录的符号链接不能按未跟踪文件比较，设备返回 `unsupported`。所选变化已不适用时，设备返回 `conflict` 和 `details.reason = "change_unavailable"`。
- 设备按同一次 Git 输出关联两侧模式、统计和 patch。选项见 [diffOptions](../../packages/agent/src/git/observe.ts)。超出[单份差异限额](../guide/reference.md#git)时只返回前缀并标记截断。文件身份来自 Git 的机器格式记录，网页不从 patch 标题推导路径。
- 标签保留已读清单和顺序。正文按需读取，单份正文的 `version` 绑定比较来源与读到的差异。网页用第一页的 `listToken` 核对整份清单，工作树同一项的内容还能在清单未变时变化，因此另核对可见正文和正在写意见的正文。正文移出缓存时保留版本号，回读时再比较。
- 差异标签持有比较两端、定格清单、意见、阅读位置和待定位的文件。滚动时视口原地更新标签的阅读位置。明确跳到当前清单内某项时换用新的位置对象。视口只在换清单、换位置对象或布局变化时恢复位置，避免滚动中跳回上一帧。普通更新先取比较两端和完整清单，再读屏幕上已有正文且仍在清单里的项。读取失败保留原页，离开视口的项不再阻挡更新。换页时按最新阅读位置定位，保留同一文件内的偏移。删除与同名新增（含未跟踪、意向添加、复制或改名移入）分开定位，其他状态变化保留位置。原项不在就依次找原顺序里的后继，最后才选新清单末项。旧清单里的正文请求只能填入它所属的清单项。
- 右侧清单和差异页内的定位共用同一动作。点定格清单里没有的文件，包括首屏尚未加载完成时，必须重新取整份清单。文件仍在就定位到它，已经不在就保留旧页。滚动只改变阅读位置，再次明确定位才会取代待定位的文件。
- 意见保留动笔时的版本和引用。对应版本离开页面后，编辑器随意见独立显示，避免把原文挂到新版本的同一行号上。
- `git.commitFile` 只读指定提交中给定路径的 blob，符号链接读取链接文字。响应包含完整 UTF-8 文本或明确的错误。删除项的全文用旧侧提交读取。搜索和查定义仍使用工作树。

### 历史与分支

- `git.history` 从固定的 `anchorOid`（首次为当前 HEAD）开始，每页读取最多 `listPageEntries` 个提交（多读一个判断是否还有下一页），返回 OID、父提交、作者、时间和主题。翻页沿用同一个 anchor，不受之后新提交的影响。
- history 的单项限额检查覆盖本次窗口内的全部提交，包括页满后多读的一项；不会为分页扫描窗口外的历史。`nextOffset` 加实际返回数量，字节限额导致的短页也沿此偏移继续。
- `git.commitMessage` 按选中的完整 40 或 64 位提交 OID 读取完整消息，与 HEAD 和父提交选择无关。原始输出及最终 `{message}` JSON 均受 `resultBytes` 限制，超限返回 `limit_exceeded`，不返回部分消息。
- `git.branches` 用 `git for-each-ref refs/heads/` 一次返回全部本地分支和检出它的工作树路径，不分页，超过结果上限时返回 `limit_exceeded`。

### 分支对比

- `git.compare` 返回分支菜单、选中两端的提交号及共同起点。端点只接受本地分支和远端跟踪分支的完整 ref 或完整的 40 或 64 位十六进制提交号。符号引用和超出[参数限制](../../packages/agent/src/git/compare.ts)的引用不进入菜单。当前分支可以选择，不作为自动基准。
- 远端 HEAD 指向的合格分支可以作为默认值。默认顺序为 origin 的远端 HEAD、origin 的 main/master、其他远端的 HEAD、其他远端的 main/master、本地 main/master。同级优先 main，再选 master，同名按远端名排序。仅按 main/master 推导远端默认值时需要核实远端已配置。
- 未传终点时比较到工作树，按当时的 HEAD 求共同起点。返回的 `headOid` 是这次读取的 HEAD，审阅页检查最新提交时沿用它，避免再次读整个工作树的状态。没有默认基准且未指定基准时不返回起点。两端没有共同祖先时省略 `mergeBaseOid`，仍可直接比较两个已知提交。超过菜单限额时保留默认和已选分支，返回 `basesTruncated: true`。
- 网页保存已解析的两端，根据比较方式把选中起点或共同起点作为 `baseOid`。核对分支时也核对所选的共同起点。明确更新后才换用新提交号。设备不保存审阅会话或工作树快照。

## 写操作

### 队列

- 写请求先解析全部 JS 参数，再执行必要的 Git 分支名称检查；这些检查失败时不入队、不通知工作区变化。通过后进入 `GitWriteQueue`（`packages/agent/src/git/queue.ts`），按 `commonDir` 串行执行：同一仓库及其全部 linked worktree 的写操作一次只执行一个。轮到某个写操作时，agent 重新核验仓库身份及相关 HEAD、index、token 和磁盘状态。队列调用结束时通知工作区变化，包括仓库不可用、状态冲突及取消。
- 设备断开控制连接时，排队中的写操作不执行。已经进入执行阶段的 Git 操作沿用自身的取消和超时条件，结束时让出队列。写超时 `gitWriteTimeout` 从 agent 收到请求开始计时，包括排队时间；读方法使用 `rpcTimeout`。
- 同一页面按设备和 `commonDir` 限制每个仓库同时只发出一个写请求，工作树各自保留提交草稿和结果（`packages/web/src/git/actions.ts`）。发起页取消时调用 `DELETE /api/devices/<deviceId>/requests/<requestId>`。
- 队列只协调本 agent 的 Git 写操作。最后一次检查后，外部程序仍可改写工作树和索引，这些改动可能被覆盖或带进提交。遇到 Git 自己的 `index.lock` 时，agent 不删除锁，也不自动重试。
- 队列通过[文件发布锁](files.md#发布锁)协调 Git 写操作和文件写入。暂存和丢弃核对所选路径时，发现本进程[仍在写入的临时文件](files.md#临时文件)会按文件身份返回 `busy`。暂存和丢弃在读取文件正文和运行原生 Git 命令时不持有发布锁，避免其他工作区的保存等待大文件或 Git 过滤器。编辑器另有[保存前的核对](files.md#保存流程)。

### 结果

- `outcome` 表示能确认的实际影响。写命令没能启动时返回 `failed`。启动后只知道 Git 报错或执行中断时返回 `unknown`，例如推送两个分支时只拒绝其中一个。Git 自行报错时，`result.exitCode` 带非零退出码，网页据此显示 Git 报错、原始输出并提示核对。设备开始终止后收到的退出码不作此用。
- Git 可能在未能更新工作树文件时返回成功。网页对直接收到和断线后找回的成功回执使用同一份 `stderr` 判断是否警告。警告不改变回执的 `outcome`，也不触发自动还原。
- stage、unstage、discard 已完成部分步骤后失败时返回 `partial` 和 `changedPaths`。创建分支成功而随后的切换失败时也返回 `partial`。continue 或 abort 失败时，只有观察到 HEAD 或索引变化，或已没有进行中的操作，才返回 `partial`。单凭操作目录的变化不能确认 Git 已推进，拒绝提交的 hook 也可能写入诊断文件。
- 提交成功、随后核对失败时返回 `unknown`，带上 `committed: true` 和已取得的提交号。网页指出已经提交，保留未能核对的原因。不自动重放的通用规则见[结果语义](protocol.md#结果语义)。

### 进程结束

Git 主进程自行退出后，设备不等钩子的后台程序、凭据助手或文件监视器退出。等待它们会阻塞同仓库后续操作。例如在 Windows 上，第一次签名提交可能启动常驻的 gpg-agent。设备继续管理后台程序所在的 [Job](platforms.md#进程集合)，但不为它延迟退出。

取消、超时或异常触发终止后，设备等到主进程退出且所在进程组或 Job 已无活动进程，才让出队列并解除工作树占用。Unix 先向进程组发 `SIGTERM`。钩子处理信号时仍能启动子进程，遍历进程表可能同时漏掉父子两者。宽限期内只有系统确认整组消失才能放行，仍有成员则向整组发 `SIGKILL`，此后才按进程状态排除僵尸。查不到进程组状态就继续等，无法查询 Job 时按平台规则退出设备进程。

写命令在设备开始终止前返回退出码，命令的成败就已确定。设备仍限时收取输出，管道未能读完时标记 `truncated`。这期间的取消、超时或输出错误不再触发终止，也不改变命令结果。取消仍可阻止后续步骤，包括提交后的核对。

### 路径参数

路径不能是 `.`，也不能包含 `.git` 段（Windows 上不区分大小写；macOS 上与 `.git` 是同一对象的大小写变体同样拒绝）。`expectedChanges` 中的路径与标记一起解析。多个键规范化为同一路径时，整批请求在入队前返回 `invalid_argument`。

### stage 与 unstage

- `git.status` 为可寻址的变化按侧提供 `stageToken` 或 `unstageToken`。网页按该侧的标记保留勾选，单项和批量请求都用 `expectedChanges` 将路径映射到选择时的标记。重命名的两端共用该行的取消暂存标记。agent 在队列内用同一规则重读状态，有一项不符即在首个写入前对整批返回 `conflict`。
- 标记按 `git status --porcelain=v2` 的 `branch.head` 显示值区分分支。显示 `(detached)` 时核对 HEAD 提交，因此无法区分同一提交上的分离 HEAD 和恰好叫 `(detached)` 的分支。网页刷新还会核对 HEAD 的符号引用，已发出的请求没有这项检查。
- 标记还核对路径、所在侧的状态及暂存模式和对象。冲突项核对各阶段的版本。暂存还区分工作树类型和子模块指针是否变化，不核对磁盘正文。取消暂存还核对 HEAD 中要恢复的版本。普通文件在同一分支上有无关提交时仍可操作。
- stage 持[发布锁](files.md#发布锁)检查整批磁盘项，放锁后再重读 Git 状态。磁盘检查与 Git 报告的删除或加入方向矛盾时，整批返回 `conflict`。只从索引移除已删除的文件，即使同名目录已出现。普通文件和符号链接暂存操作时的磁盘内容。子模块只有指针变化时才能暂存 gitlink，只有内部修改时返回 `unsupported`；gitlink 冲突返回 `unsupported`；目录和特殊文件返回 `conflict`，不递归暂存。
- unstage：恢复 HEAD 中同名的文件、链接或 gitlink；没有 HEAD、没有同名项或同名项是目录时，只移除该 index 项。普通的 rename 由浏览器传两端，“只取消暂存新路径”只传新路径。具体 Git 调用见 `packages/agent/src/git/changes.ts`。
- 写前检查：对将要加入 index 的每个路径，agent 查找 index 中按 `/` 边界、按原始字节判断的严格祖先或后代。它们不在本次移除范围内时，整次请求返回 `conflict`，并返回受 `listPageEntries` 与结果大小预算限制的占用路径，超限标记 `truncated`，提示先暂存旧项的删除或先取消暂存新项。
- stage 和 unstage 只处理请求中列出的路径，不自行加入 rename 的另一端。每一步只改变明确的路径；unstage 不写工作树，两者都不递归子模块。

### discard

- `worktree` 从 index 恢复工作树，`all` 从 HEAD 同时恢复 index 和工作树。单独丢弃未跟踪文件或符号链接时只删除该项，保留同路径的暂存删除或重命名。目录和嵌套仓库不会被删除。
- `all` 恢复暂存删除或重命名的旧路径时，即使 Git 忽略了该路径或 `git add -N` 留下了占位，已有文件或链接也会阻止整批操作。只有旧路径与本次一并移除的跟踪项指向同一个单链接对象时才放行。这样仅改大小写的重命名即使分成删除和新增两行，同时选中也能恢复，单独选旧名不会覆盖新名下的内容。
- 浏览器先调用 `git.review`（读方法，不进队列），得到完整的确认路径（`all` 时包括 rename 的源路径）、每项动作（恢复或删除）和 `reviewToken`。同一确认框只采用首次成功的结果，重连和返回前台后的重读不能替换它。`git.discard` 原样提交路径、范围和 reviewToken。agent 在队列内重新计算，路径或 token 不同时返回 `conflict`，需要重新审查。
- reviewToken 摘要 repoId、范围、路径集合、索引摘要，以及每项的来源 index 或 HEAD 项、磁盘类型、文件内容的 SHA-256 或链接内容。只读取所选路径的内容。审查期间 HEAD 或 index 变化时返回 `conflict`。
- 执行丢弃时，agent 在首步写入前持发布锁复查整批路径的存在性、对象身份、模式、大小和修改时间。逐项删除在同一次持锁内复查并删除。若已经修改索引或删除文件，在启动 Git 恢复前再复查待恢复的路径，计入本次删除的同一目录项。发现变化即停止并保留[已完成的步骤](#结果)。
- 路径占用检查：agent 从仓库根目录逐级 `lstat` 每个路径，不跟随链接。必经的祖先是文件、链接或特殊项，或者目标位置是目录或特殊项时，整次请求返回 `conflict` 和 `blockedPaths`（目录时附其子项名称），由用户先在文件工具中处理。`all` 还做与 stage 相同的 index 祖先和后代检查。
- 父仓库不丢弃子模块内容，涉及 gitlink 时返回 `unsupported`。`worktree` 范围不处理冲突项。

### commit

- 提交说明独立于 Git 状态，用户写完说明仍可调整暂存区。按下“提交”时，浏览器随说明发送 Git 面板当前的 [`indexToken`](#token)。无论暂存由谁操作，都以这次状态为准。
- 设备在[队列](#队列)内核对令牌，用 `git write-tree` 留下项目 hook 运行前的树。再次核对令牌，并用 `git diff --cached --quiet` 确认当前索引与留下的树相同后才执行 `git commit -F -`。发现目标变化时返回 `conflict` 和 `details.reason = "commit_changed"`，网页保留说明并刷新面板。项目 hook、身份和签名照常生效。外部程序仍可能在最后一次检查后改写索引或移动 HEAD。
- `post-commit` 可以移动 HEAD。为对照本次提交与先前留下的树，agent 只对该次命令设置 `core.abbrev` 为仓库的完整对象号长度，并从 Git 提交摘要中取出提交号。内容不同时返回差异及是否截断。无法识别提交号或读取差异时按[结果](#结果)返回已知事实。

### 分支

- 分支名先用 `git check-ref-format refs/heads/<name>` 检查，以 `-` 开头的名称被拒绝。
- 创建分支从指定提交或当前 HEAD 开始，仓库还没有提交时返回 `conflict`；可以选择随后切换。创建和切换都不递归子模块。
- 切换和删除带浏览器看到的 `refOid`，分支已指向其他提交时返回 `conflict`。切换不强制覆盖未提交的修改；删除使用 Git 的普通删除规则，不使用强制删除。具体调用见 `packages/agent/src/git/refs.ts`。

### 三份独立状态

- 浏览器草稿、磁盘文件和 Git index 是三份独立的状态。stage 读取磁盘上的当前内容，不读取未保存的草稿；所选文件有未保存草稿时，浏览器先请用户确认暂存磁盘版本。commit 只提交 index。
- discard、pull、切换分支和 abort 修改磁盘后，当前稿沿[文件观察规则](files.md#草稿)采用 clean 正文或保留 dirty 内容；草稿不阻止这些操作。

## 同步与认证

- 打开同步菜单时，工作台通过 `git.remotes` 读取 `git remote` 列出的名称。指定 remote 的 fetch 在队列内重新核对名称是否存在。名称相同不保证 URL 相同。
- 默认 fetch、pull 和 push 按执行时的 Git 配置运行。工作台显示的 upstream 来自 `git.status`，本地跟踪分支名可能与远端分支名不同，不能据此推断推送目标。agent 不传入 `--rebase`、`--ff-only` 或 `--force`。
- [首次推送条件](../guide/usage.md#分支拉取推送和冲突处理)满足时，[agent](../../packages/agent/src/git/remotes.ts) 只为本次推送传入 `-c push.autoSetupRemote=true`。由 Git 选择目标、设置上游和分支拉取策略。读取配置时排除只对 `git config` 生效的 `GIT_CONFIG`，以免漏掉推送实际使用的设置。
- pull 和 push 带 `expectedHead`（`symbolicRef` 和 `oid`）。agent 在队列内执行同步前与当前 HEAD 完整比较，不同时返回 `conflict`。首次推送的查询放在这次核对之前。匹配到当前分支但没有显式指定推送远端时，Git 仍可使用唯一远端。未匹配到分支或查询失败时，原样推送。
- pull 在[整棵工作树受保护](files.md#发布锁)期间只执行一次原生 `git pull`，设置 `GIT_EDITOR=true` 和 `GIT_SEQUENCE_EDITOR=false`。产生合并提交时接受默认说明，启动交互式 rebase 编辑器时失败，快进不受影响。
- 执行身份、`HOME`、`PATH`、Git 配置、SSH 和 HTTPS 凭据 helper、代理都来自 agent 进程的环境，由前台运行的终端、服务管理器或容器提供。Windows 上直接启动原生 Git。
- 设置 `GIT_TERMINAL_PROMPT=0`，不提供控制终端或交互输入。需要交互的认证（输入密码、确认 host key、输入私钥口令）会失败并返回 Git 的错误。第三方 helper 如果仍在等待输入，会在 `gitWriteTimeout` 后被取消。解决方法是在与 agent 相同的用户和环境中用终端完成配置；在 Shell 中临时 `export` 的变量不影响已经运行的 agent。
- 失败或中断的同步可能已经取回部分 ref 或推送了部分分支。按[结果](#结果)的规则报告，浏览器刷新后显示真实的 refs，不自动重发。

## 冲突与进行中的操作

### 识别

每次 status 都从当前工作树的原生 Git 状态[识别进行中的操作](../../packages/agent/src/git/in-progress.ts)，因此也能识别在终端中开始的操作。手动提交和操作栏共用一次读取的提交标记，继续和中止还需核对整次操作。

- 无法识别或读取失败时操作为 `unknown`，不返回 token，继续和中止都不可用，界面只给出原因和终端入口。
- 操作 token 在[提交校验](#token)的基础上纳入操作类型、相关根引用、合并消息和当前操作目录中各文件的名称与内容。同一 HEAD 和索引下，另一组补丁可能只换了下一封邮件，另一次中止也可能回退到不同的提交。读取整个操作目录免去逐项解释 Git 的队列格式，代价是长队列增加读取量，目录中的编辑器备份也会使旧请求失效。只改工作树正文不会改变 token。

### 继续与中止

- 继续要求没有未解决的冲突。rebase-merge 还要求 `git-rebase-todo` 和 `done` 中除空行和注释外的命令都是 `pick` 或 `p`；出现其他命令（如 reword、edit、squash、fixup、exec、break、drop 或保留合并结构的步骤）时不能在网页中继续，需要在终端完成。apply 后端的 rebase 和 am 不检查 todo。
- 仅当主要阻挡原因是未解决的冲突时，操作携带 `blocked: "conflicts"`，浏览器据此显示本地化提示。特殊 rebase 步骤、注释前缀探测失败和 unknown 使用自身 reason，不带该字段。
- 继续和中止先读取操作目录和合并消息。为避免长队列延长检查后的竞争窗口，索引核对和变基中止特有的工作树检查都放在这次读取之后。过期请求返回 `details.reason: "operation_changed"`，浏览器只为这类错误提示重新核对操作和暂存内容。其他错误保留各自的原因。
- 中止对所有已识别的操作提供入口。原生 rebase 中止可能清除与冲突无关的工作树编辑，因此 `git.abort` 仅在中止 rebase 前在队列内重读全仓状态。操作仍然相符且 Git 报告非冲突的已跟踪项有未暂存改动时，沿用[丢弃更改](#discard)的占用路径反馈，拒绝整次中止。原分支的同名文件可能替换整个子模块目录，因此保留对子模块的检查。冲突项的编辑仍属于主动放弃的解决进度。其他风险见[冲突与继续](../guide/usage.md#分支拉取推送和冲突处理)。
- `git.continue` 和 `git.abort` 带确认时的 `expectedOperation`（类型和 token）。agent 在队列内重新识别并比较，不同时返回 `conflict`，不执行命令；一致时执行 `git <操作> --continue` 或 `git <操作> --abort`，并设置 `GIT_EDITOR=true` 以接受已有的提交说明，hooks 和签名照常生效。
- 继续可能进入下一个冲突。命令报错后，设备重读操作和索引以判断是否[部分完成](#结果)。命令成功后的状态由浏览器[刷新](#自动刷新)。
- 冲突的解决方式是在文件工具中编辑并保存，再在 Git 中 stage 该路径，或以删除作为解决。agent 不根据文件中是否还有冲突标记自动 stage。gitlink 冲突在子仓库或终端中处理。

## 自动刷新

- 事件的产生和浏览器的刷新节奏见[变化监听](files.md#变化监听)。正在观察的路径和 Git 元数据的变化都会产生 `workspace.changed`，agent 自己的 Git 写操作结束时立即发送。
- 状态视图在收到刷新时于当前 offset 重新读取（见[翻页](#翻页)）。
- 自己发起的写操作结束后（无论结果如何），浏览器立即重读状态。写操作结果未确认时，刷新后显示的 HEAD、index 和 refs 就是判断依据。

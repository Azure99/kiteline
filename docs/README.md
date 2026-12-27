# 文档地图

Kiteline 的文档分为三组：使用与部署、开发与发布、架构与行为契约。项目简介和快速开始见[仓库首页](../README.md)。

## 使用与部署

| 文档                                                                                      | 内容                                                                             |
| ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [部署 server](guide/server.md) · [English](guide/server.en.md)                            | Docker 与原生部署、初始化、HTTPS 反向代理、重置密码、备份与恢复、升级、迁移      |
| [接入设备](guide/devices.md) · [English](guide/devices.en.md)                             | 系统要求、网页接入、后台运行、系统依赖、升级、退回、卸载、重新绑定               |
| [接入设备：高级场景](guide/devices-advanced.md) · [English](guide/devices-advanced.en.md) | 手工安装、代理与证书、容器                                                       |
| [使用工作台](guide/usage.md) · [English](guide/usage.en.md)                               | 设备与工作区、终端、文件、Git、访问开发服务                                      |
| [定时任务](guide/scheduled-tasks.md) · [English](guide/scheduled-tasks.en.md)             | 创建任务、计划规则、执行环境、运行记录、命令行                                   |
| [远程 CLI](guide/cli.md) · [English](guide/cli.en.md)                                     | 下载、签发凭据与登录、与 coding agent 协作、接续终端、选择目标、短命令、文件传输 |
| [参考](guide/reference.md) · [English](guide/reference.en.md)                             | 维护命令、退出码与自动化、配置、限额、文件位置和排错                             |

## 开发与发布

| 文档                                 | 内容                                                   |
| ------------------------------------ | ------------------------------------------------------ |
| [源码开发](development/setup.md)     | 开发环境、本地运行、检查与测试、手工验证               |
| [构建与发布](development/release.md) | CI 完整构建与发布、本机验证、产物结构、依赖升级        |
| [构建输入](../release/README.md)     | `release/` 下每个固定输入文件的含义和更新方式          |
| [部署示例](../deploy/README.md)      | `deploy/` 下 Compose、systemd、launchd、WinSW 示例文件 |

## 架构与行为契约

| 要改的内容                                     | 从这里开始                                    |
| ---------------------------------------------- | --------------------------------------------- |
| 新增 RPC、事件、数据通道或页面，划分各端的责任 | [架构](design/architecture.md)                |
| 请求、授权、取消、结果未确认和连接恢复         | [通信契约](design/protocol.md)                |
| 会话创建、录制、附着、输入、尺寸和重连         | [终端](design/terminal.md)                    |
| 程序状态、提醒身份、到访和系统通知             | [程序报告与提醒](design/reminders.md)         |
| 编辑草稿、保存冲突、文件操作、传输和变化通知   | [文件](design/files.md)                       |
| 工作树写入、提交、同步和审阅                   | [Git](design/git.md)                          |
| 端口建议、开发服务代理及其安全边界             | [开发服务访问](design/http-access.md)         |
| 调度、执行、停止和记录恢复                     | [定时任务](design/scheduled-tasks.md)         |
| 网页布局、焦点、反馈和文案                     | [界面交互](design/interaction.md)             |
| 安装、升级、锁、绑定和进程启停                 | [agent 安装与运行](design/agent-lifecycle.md) |
| 原生组件、系统服务和各平台差异                 | [平台实现](design/platforms.md)               |

# Changelog

本项目的所有重要变更都记录在此文件中。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.1] - 2026-12-25

### 新增

- GitLab 支持：凭证校验、最新 release/tag、分支列表、基线提交与双向 compare；按主机名中的 `gitlab` 标签识别 GitLab.com 与自建实例，操作日志记录 GitLab 请求。
- 部署跟踪以运行中的 Compose 主服务为准：优先读取镜像的 `org.opencontainers.image.revision`、镜像版本或标签；本地构建可按镜像创建时间从 Git reflog 推断，并标注 `deployedBranch`；无法确认时不回退到工作区提交。
- 部署服务合并 Compose、本机关联进程与独立容器；没有 Compose 文件时仍可通过端口发现服务。
- 主面板窄视口（<1024px）左右面板互斥折叠并带过渡动画；点击端口地址复制；界面文案跟随 DSH 语言切换。
- 客户端交互动效：添加表单变形展开、分支弹层径向展开、检查/更新流光边框、项目卡折叠展开、停止确认分裂/收回、复制成功反馈，并适配 `prefers-reduced-motion`。

### 变更

- Compose 配置变为可选，缺少 Compose 文件不再报错。
- CI 矩阵改为最低支持与最新版本（Node.js 20/26），macOS 使用 Intel runner。

### 文档

- 更新 README、ARCHITECTURE 与 AGENTS.md。

## [0.1.0] - 2026-12-18

首个公开版本。

### 新增

- 部署跟踪：读取本地 git 版本、分支、提交与 Docker Compose 服务，查询 GitHub 最新 release/tag，计算部署提交相对基线分支的落后提交数。
- 更新入口：在 DSH 中新建对话并填入更新提示词，插件本身不执行 git 或 Docker 命令。
- 端口发现：按服务或进程分组列出本机 TCP 监听端口，展示 HTTP 状态、访问地址、进程、PID 与命令行，支持过滤、仅 Web 服务、打开、复制地址与两步确认停止进程。
- 凭证管理：在 DSH「设置 → local-server-panel」按 GitHub 主机添加、编辑、测试与删除凭证；面板常显匿名 API 剩余额度，测试凭证时显示该令牌的额度。
- 操作日志：项目卡内可展开最近的 git 命令与 GitHub API 请求记录，令牌以凭证名称或环境变量名替代。
- 支持 github.com、GitHub Enterprise Server 与 GitHub Enterprise Cloud 的主机寻址。

### 安全

- 所有 HTTP 路由仅接受 loopback 客户端、loopback Host 头、同源 Origin 与 `Sec-Fetch-Site: same-origin|none`。
- 令牌只保存在 Host 侧，任何响应只返回主机与时间元数据；GitHub 请求拒绝跟随重定向，令牌不会发往保存时指定主机之外的主机。
- 数据目录 `0700`、凭证文件 `0600`；所有本机命令通过 `execFile` 参数数组执行，不拼接 shell。
- 停止端口需 UI 二次确认，服务端重新校验 PID 与端口归属后才发送信号，并拒绝 DSH 自身进程。

### 已知限制

- 只支持 TCP；Docker Desktop 代理进程可能缺少 `cwd`，停止端口通常只停掉宿主转发进程。
- 令牌为明文，安全性仅依赖文件权限；端口探测不校验 TLS 证书。

[Unreleased]: https://github.com/a19q/local-server-panel/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/a19q/local-server-panel/releases/tag/v0.1.1
[0.1.0]: https://github.com/a19q/local-server-panel/releases/tag/v0.1.0

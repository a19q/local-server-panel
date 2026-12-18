# local-server-panel

![local-server-panel 界面](docs/images/panel.png)

[![test](https://github.com/a19q/local-server-panel/actions/workflows/test.yml/badge.svg)](https://github.com/a19q/local-server-panel/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 简介

DSH 主面板插件，把本地部署版本跟踪与本机端口发现合并到一个页面：左侧查看已登记 GitHub 项目的部署版本、基线差距与 Compose 服务，右侧查看本机监听端口与 Web 服务。

## 能做什么

- **部署跟踪**：读取项目本地 git 版本、提交、分支与 Docker Compose 服务，查询 GitHub 最新 release/tag，计算部署提交相对基线分支的落后提交数。
- **更新入口**：点击「更新」在 DSH 中新建对话并填入更新提示词，插件本身不执行 git 或 Docker 命令。
- **端口发现**：按服务或进程分组列出本机 TCP 监听端口，显示 HTTP 状态、访问地址、进程、PID 与命令行，支持过滤、仅 Web 服务、打开、复制地址和两步确认停止进程。
- **凭证管理**：在 DSH「设置 → local-server-panel」添加、编辑、测试和删除各 GitHub 主机的凭证；凭证卡与设置页常显绿色的 `Unauthenticated rate limit 剩余/上限`，各凭证点击「测试」显示 `令牌有效 · Rate Limit 剩余/上限`。
- **操作日志**：项目卡内可展开最近调用记录，完整显示 git 命令或 GitHub API curl 请求；令牌值用凭证名称或环境变量名替代。

## 快速开始

- 需要 Node.js `>=20`（见 `.nvmrc`）。运行期零第三方依赖；`npm install` 只安装 ESLint / Prettier 等开发工具。
- 从 [Releases](https://github.com/a19q/local-server-panel/releases) 下载 `a19q-local-server-panel-*.tgz`，作为 DSH 插件加载（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`），启用后侧栏出现 `local-server-panel` 入口，有项目可更新时图标显示提示点。本项目不发布到 npm。
- 数据保存在 `~/.dsh/local-server-panel/`：项目为 `projects.json`，凭证为 `credentials.json`（目录 `0700`、文件 `0600`，令牌明文保存，仅依赖文件权限保护）。可用 `DSH_LOCAL_SERVER_PANEL_DATA_FILE` / `DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE` 覆盖路径；首次启动会尝试迁移旧 `deployment-manager` 数据。
- GitHub 令牌优先级：已保存凭证 → Host 环境变量 `GITHUB_TOKEN`（优先）或 `GH_TOKEN`（仅 github.com）→ 匿名访问。公开仓库无令牌也可匿名检查更新（60 次/小时），私有仓库需要令牌。
- 开发：`npm test` 运行 Node 内置测试，`npm run lint` 与 `npm run format:check` 检查代码风格。修改 Host 侧文件后需完全重启 DSH 使插件生效，仅修改 `client.js` 刷新页面即可。

## 使用

- **主面板**：固定高度双栏布局，左右各自滚动，窄屏降级为单列。顶部四张统计卡显示本地部署数、凭证数、Web 服务/端口数和端口自动刷新状态；点击凭证卡打开凭证设置页。
- **项目卡**：首张默认展开，折叠状态保存在 localStorage。展开后包含版本、提交、部署服务、调用日志与「检查更新」「移除项目」；「移除项目」只删除登记记录。
- **凭证**：名称必填；编辑时可改名称，令牌留空保留原令牌，输入新令牌则替换；令牌输入框可切换显示/隐藏，保存或删除后不再显示令牌。
- **端口**：每 5 秒轮询一次，仅在面板激活、页面可见且未暂停时执行；「停止」需在 3 秒内再次确认，SIGTERM 未生效时可强制结束；DSH 自身进程不提供停止按钮。
- **接口**：所有路由挂在 `/api/local-server-panel` 下：
  - `GET /projects`、`GET /projects/branches`、`POST /projects`、`POST /projects/baseline`、`POST /remove`、`POST /refresh`
  - `GET /credentials`、`GET /credentials/anonymous-rate-limit`、`POST /credentials`、`POST /credentials/remove`、`POST /credentials/test`
  - `GET /ports?refresh=1`、`POST /ports/refresh`、`POST /ports/stop`
  - 项目与凭证接口直接返回快照对象；端口接口返回 `{ ok: true, data: { generatedAt, tool, services, totals } }`。

## 兼容与限制

- 只支持 TCP，不显示 UDP；端口归属以扫描时刻为准，进程刚重启时可能短暂显示旧 PID。
- Docker Desktop 的代理进程可能缺少 `cwd` 而落入「未识别服务」；停止端口通常只停掉宿主转发进程，容器仍在运行，需要 `docker stop` 才会真正下线。
- 停止等同 `kill`，没有服务管理器托管时进程不会自动拉起；移除项目不删除文件、不停止服务、不清理 Docker 卷。
- 端口探测会向本机端口发送 `GET /`，可能出现在服务访问日志中，且不校验 TLS 证书。
- 接口只接受本机 loopback 请求；不上传文件、对话或密钥。运行依赖本机 `lsof` / `ss`、`ps` 与可选的 `docker` 命令。

## 贡献

- 提交前请确认 `npm test`、`npm run lint`、`npm run format:check` 全部通过；CI 会在 Node 20/22/24 上重复这些检查。
- 代码风格由 Prettier 统一（无分号、单引号、100 列），提交前可运行 `npm run format`。
- 架构与模块职责见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 许可证

[MIT](LICENSE) © a19q

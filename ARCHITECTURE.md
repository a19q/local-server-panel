# local-server-panel 架构文档

## 1. 项目结构（Project Structure）

```
local-server-Panel/
├── index.js            # Host 插件入口：注册 /api/local-server-panel 路由、安全校验、旧数据迁移
├── core.js             # 项目注册表、git/Compose 本地检查、GitHub 发布与提交比较、快照组装
├── ports.js            # 本机 TCP 端口扫描、HTTP 探测、进程停止、端口到项目的关联
├── credentials.js      # 按 GitHub 主机保存令牌，负责主机规范化与 API 地址推导
├── operations.js       # 基于 AsyncLocalStorage 的单次检查操作日志
├── client.js           # 浏览器端单文件 UI：侧栏图标、主面板、运行时中英文词典与样式
├── cordis.patch.yml    # DSH bundle patch：以 insert 方式注册 host + client 双面插件
├── package.json        # 包元数据、exports、DSH 集成声明、npm test 脚本
├── locale/
│   ├── zh.json         # 插件管理器中显示的中文标题与说明
│   └── en.json         # 插件管理器中显示的英文标题与说明
├── icon.svg            # 插件图标
├── test/
│   ├── api.test.js     # Host HTTP 路由测试（注入桩扫描器，不执行外部命令）
│   ├── core.test.js    # 仓库解析、版本比较、凭证、ProjectStore 等测试
│   └── ports.test.js   # lsof/ss 解析、探测、停止进程、项目关联测试
└── README.md           # 用户文档：功能、权限、接口与已知限制
```

仓库是扁平单包结构，没有构建步骤、打包器或源码子目录；Host 与浏览器端代码都直接以 ES module 形式发布。

## 2. 高层系统图（High-Level System Diagram）

```
┌──────────────────────────── DSH Web 客户端（浏览器） ────────────────────────────┐
│  client.js（window.__ModuleLoader__ 加载的单文件模块）                            │
│   ├─ SidebarIcon  → 侧栏入口 local-dev-server（order -10，可更新时显示提示点）     │
│   ├─ Panel        → 左栏项目卡 / 右栏端口列表 / 顶栏统计卡                         │
│   ├─ store        → 项目快照订阅、串行化 mutation、防乱序 revision                 │
│   └─ 5 秒端口轮询（仅面板激活、页面可见且未暂停时）                                 │
└───────────────────────────────────┬─────────────────────────────────────────────┘
                                    │ 同源 fetch
                                    │ GET/POST /api/local-server-panel/*
┌───────────────────────────────────▼─────────────────────────────────────────────┐
│ DSH Host（Node.js 进程，Cordis/DSH 插件运行时）                                   │
│  index.js：loopback / Host / Origin / Sec-Fetch-Site 校验 + 路由分发               │
│   ├─ core.js         ProjectStore：本地 git、Docker Compose、GitHub API、版本判定  │
│   ├─ credentials.js  CredentialStore：(host, token) 文件存储                      │
│   ├─ ports.js        端口扫描器：枚举、HTTP 探测、停止进程、项目关联                │
│   └─ operations.js   AsyncLocalStorage 操作轨迹（随快照返回给 UI）                 │
└──────┬──────────────────────┬───────────────────────┬───────────────────────────┘
       │ execFile（参数数组）  │ fetch（HTTPS）         │ fs（原子写 + 私有权限）
       ▼                      ▼                        ▼
 本机命令与进程          GitHub REST API          ~/.dsh/local-server-panel/
 git / docker compose    api.github.com 或        projects.json
 docker ps / lsof / ss   GitHub Enterprise        credentials.json（0600）
 ps / kill               （GHE / GHEC）            （可由环境变量覆盖）
```

主要数据流：

1. DSH 通过 `cordis.patch.yml` 的 `insert` 加载本包；Host 侧 `apply()` 注册 HTTP 路由，Client 侧注册 `main` 与 `sidebar.panellist` 两个 UI 槽位。
2. 主面板并行请求项目快照与端口快照。项目快照按项目读取本地 git 与 Compose 状态，并用缓存决定是否需要请求 GitHub；端口快照执行本机命令枚举监听端口并做短超时 HTTP 探测。
3. 项目操作（添加、移除、切换基线、检查更新、凭证维护）通过 POST 请求更新文件存储后返回新快照；端口停止是独立请求，服务端在发送信号前重新确认 PID 仍在该端口监听。
4. 「更新」按钮不执行 git/Docker：它通过 `workspaces.create` 建立工作区，再用 `uiWorkspace.startSession` 打开带更新提示词的新对话。

## 3. 核心组件（Core Components）

### 前端组件

#### 侧栏入口（SidebarIcon）

- 名称：`SidebarIcon`（`client.js`）
- 职责：渲染侧栏图标与更新提示点；从共享快照统计可更新项目数，数量大于 0 时显示警示圆点。
- 技术栈：React（`React.createElement`，由 DSH 客户端运行时注入）、DSH sidebar 槽位、运行时 i18n。
- 部署位置：DSH Web 客户端，注册到 `sidebar.panellist` 槽位，id `local-dev-server`，`order: -10`。
- 主要调用方或被调用方：由 DSH 侧栏渲染；数据来自 `store` 中的项目快照。

#### 主面板（Panel）

- 名称：`Panel`（`client.js`）
- 职责：固定高度双栏布局，视口宽于 1024px 时左右并排；视口窄于 1024px（与 DSH 自动隐藏侧栏的阈值一致）时仍为左右布局并互斥展开：展开的一侧占满主宽度，另一侧收缩为 46px 窄条（本地部署在左、本机端口在右）；仅收缩侧渲染折叠按钮，窄条只显示居中的展开箭头、不显示标题文字，点击箭头窄条可切换展开，展开侧标题为普通标题、不带折叠图标。点击部署服务或打开添加表单会自动展开对应列表。左栏项目卡展示版本、部署提交、落后基线的提交数与部署服务（合并 Compose 服务、关联的本地进程和独立容器，点击可定位右栏对应端口），并在项目标题处展示该项目独立的更新时间，提供检查更新、可模糊筛选的基线分支选择、移除项目与更新入口；右栏展示本机端口，支持按服务/进程分组、过滤、仅显示 Web 服务、点击地址标签复制对应地址，以及两步确认停止；顶栏提供四张统计卡（本地部署、凭证、Web 服务、端口自动刷新），容器宽度 ≤900px（完整大卡即将因底部说明文字换行）时仅隐藏 `.lsp-stat-hint`，保持四列卡片布局，其中端口自动刷新卡展示端口上次更新时间，凭证卡常显 GitHub 匿名 API 剩余额度，点击时打开 DSH 应用设置中的 local-server-panel 页面；添加项目仍使用面板表单。凭证管理组件 `CredentialSettings` 注册在应用设置插槽 `settings.section`，与面板共用匿名额度查询 `GET /credentials/anonymous-rate-limit`；各凭证的令牌额度在测试凭证时通过 `POST /credentials/test` 返回并显示在对应凭证行。
- 技术栈：React hooks、单文件 CSS（以 `<style>` 节点注入）、`fetch`、`AbortController`、localStorage。
- 部署位置：DSH Web 客户端，注册到 `main` 槽位，key 为 `local-dev-server`。
- 主要调用方或被调用方：调用 `/api/local-server-panel` 下的项目、凭证与端口接口；使用 DSH 的 `uiWorkspace.pickDirectory()` 选目录、`workspaces.create()` 与 `uiWorkspace.startSession()` 打开更新对话。

#### 客户端运行时状态与 i18n

- 名称：`store`、`en` / `zh` 词典
- 职责：`store` 保存项目快照与加载状态，串行化 mutation 并用 revision 丢弃过期响应；`en` / `zh` 词典覆盖面板、设置页与侧栏全部文案（包括匿名额度文案 `cred.anonymousQuota`），`locale/` 下的 JSON 只用于插件管理器标题与说明；`useLocaleRevision` 订阅 DSH locale 变化触发重渲染。
- 技术栈：原生对象订阅（`subscribe` / `setState`）、React `useEffect`、DSH locale 服务。
- 部署位置：浏览器内存；展开状态与端口分组模式存入 localStorage。
- 主要调用方或被调用方：`Panel` 与 `SidebarIcon` 订阅快照；`ctx.locale.register` / `ctx.locale.bind` 提供翻译函数。

### 后端组件

#### 插件入口与 HTTP API（index.js）

- 名称：`apply(ctx, config)` 与请求处理器
- 职责：解析存储路径、执行旧 `deployment-manager` 数据迁移、创建 `CredentialStore` / `ProjectStore` / 端口扫描器；在 `ctx.webServer.register` 上以 prefix 形式挂载 `/api/local-server-panel`，完成 loopback、Host 头、Origin 与 `Sec-Fetch-Site` 校验；负责 JSON body 解析（64 KiB 上限）、错误码到 HTTP 状态的映射、项目/凭证/端口路由分发。
- 技术栈：Node.js ES modules、DSH `webServer` 服务（通过 `inject = ['webServer']`）、可选 `workingDirectory` 服务。
- 部署位置：DSH Host Node.js 进程内。
- 主要调用方或被调用方：被浏览器客户端调用；调用 `core.js`、`credentials.js`、`ports.js`、`operations.js`。

#### 项目注册表与检查（core.js）

- 名称：`ProjectStore` 及 `inspectLocal`、`fetchLatestInfo`、`fetchCompareInfo` 等
- 职责：持久化项目配置；首次无数据时从工作目录默认目录及 `~/Desktop/LoopForge` 播种（只接受 `Tencent/LoopForge`）；按项目检查 git 状态（HEAD、分支、describe、tag、remote、dirty、最近提交）、Docker Compose（配置文件查找、`docker compose config/ps`、回退解析、主服务与依赖服务判定）、远端发布/tag/分支/提交比较（GitHub REST API 或 GitLab `/api/v4`）；计算版本轴（release/tag）与提交轴（基线分支）两类更新结论，并组装项目快照。
- 技术栈：Node.js `child_process.execFile`、`fs`、全局 `fetch`（15 秒超时、拒绝跟随重定向）、内存 TTL 缓存。
- 部署位置：DSH Host 进程内。
- 主要调用方或被调用方：由 `index.js` 调用；调用本机 `git`、`docker compose`、`docker` 命令与 GitHub / GitLab REST API；读取 `credentials.js` 提供的令牌。

#### 端口扫描与进程管理（ports.js）

- 名称：`createPortScanner`、`stopPortProcess`、`associate`
- 职责：用 `lsof`（失败回退 `ss`）枚举 TCP 监听端口，用 `ps` 补充进程信息、`lsof` 读取工作目录、`docker ps` 读取容器端口映射；对端口做一次 550 ms、16 KiB 上限的 HTTP/HTTPS `GET /` 探测并提取状态码、Server 头与页面标题；端口列表缓存 2.5 秒、探测结果缓存 20 秒；停止进程时校验 PID 与端口归属，先 SIGTERM，显式 `force` 且宽限期内未退出才补 SIGKILL，拒绝 DSH 自身进程；纯函数 `associate` 按 cwd、Compose 发布端口、Docker 容器名把端口关联到项目。
- 技术栈：Node.js `child_process.execFile`、`http` / `https`、`process.kill`。
- 部署位置：DSH Host 进程内；一个插件实例对应一个扫描器实例。
- 主要调用方或被调用方：由 `index.js` 的 `/ports`、`/ports/refresh`、`/ports/stop` 调用；调用本机命令与端口服务，向目标进程发信号。

#### 凭证存储（credentials.js）

- 名称：`CredentialStore`
- 职责：维护 `(host, token)` 注册表；规范化主机（仅 HTTPS、拒绝 userinfo/路径/查询/片段）、推导 API 与 Web 基地址（GitLab 主机为 `https://<host>/api/v4`）；令牌只在本机文件中，`list()` 仅返回元数据；支持环境变量兜底（仅 `github.com`）、错误信息脱敏、最多 20 个主机。
- 技术栈：Node.js `fs`、URL API。
- 部署位置：DSH Host 进程内，数据落盘到 `~/.dsh/local-server-panel/credentials.json`。
- 主要调用方或被调用方：`index.js` 的凭证路由与 `core.js` 的 `tokenFor()`。

#### 操作日志（operations.js）

- 名称：`withOperationLog` / `recordOperation` / `withOperationProject`
- 职责：用 `AsyncLocalStorage` 在一次强制刷新或普通快照请求内收集 git/GitHub/GitLab 调用条目（时间、方法、URL、状态、耗时、错误），上限 200 条；不在作用域内时记录为空操作。
- 技术栈：Node.js `async_hooks`。
- 部署位置：DSH Host 进程内，仅随响应返回，不持久化。
- 主要调用方或被调用方：`core.js` 的远端 API/git 调用点记录；`index.js` 在项目快照响应中附加 `operations`。

## 4. 数据存储（Data Stores）

| 名称 | 类型 | 用途 | 关键对象/字段 |
| --- | --- | --- | --- |
| `~/.dsh/local-server-panel/projects.json` | JSON 文件 | 项目注册表；原子写入（临时文件 + rename） | `schemaVersion`、`updatedAt`、`projects[]`：`id`、`name`、`owner`、`repo`、`host`、`repoUrl`、`localPath`、`commitBaseline`、`createdAt`、`updatedAt` |
| `~/.dsh/local-server-panel/credentials.json` | JSON 文件，目录 `0700`、文件 `0600` | 按主机保存 GitHub 令牌；令牌明文，无加密 | `schemaVersion`、`credentials[]`：`host`、`token`、`createdAt`、`updatedAt` |
| 浏览器 localStorage | 键值存储 | 记住端口分组方式与展开的项目卡 | `local-server-panel:mode`、`local-server-panel:expanded` |
| ProjectStore 内存缓存 | 进程内 Map | 避免重复检查；凭证变更时清空远程缓存 | `projectCache`、`localCache`、`latestCache`、`compareCache`、`tagCache`、`branchCache`、`allInFlight` |
| 端口扫描器内存缓存 | 进程内 Map/变量 | 端口列表 2.5 秒缓存、探测结果 20 秒缓存、并发去重 | `cache`、`pending`、`probeCache` |

存储路径可由 `DSH_LOCAL_SERVER_PANEL_DATA_FILE` / `DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE` 覆盖；`DSH_HOME` 可改变默认根目录。仅当两个文件都使用默认路径时，首次启动才会从旧 `~/.dsh/deployment-manager/` 复制 `projects.json` 与 `credentials.json`（只复制，不移动、不删除）。仓库不包含数据库、消息队列或远端存储。

## 5. 外部集成 / API（External Integrations / APIs）

| 外部系统 | 用途 | 集成方式 | 认证方式 | 关键数据流 |
| --- | --- | --- | --- | --- |
| GitHub REST API | 查询最新 release/tag、分支列表、基线分支 HEAD、部署提交与基线的比较结果、令牌额度 | HTTPS `fetch`，15 秒超时，`redirect: 'manual'`，重定向视为失败 | `Authorization: Bearer <token>`；令牌来自 `CredentialStore`，`github.com` 可用 `GITHUB_TOKEN` / `GH_TOKEN` 兜底 | 请求 `repos/{owner}/{repo}/releases/latest`、`/tags?per_page=100`、`/branches?per_page=100`、`/commits?per_page=1&sha=<baseline>`、`/compare/{base}...{head}`、`/rate_limit`；结果写入 TTL 缓存并组装进项目快照 |
| GitLab REST API | 查询最新 release/tag、分支列表、基线分支 HEAD、部署提交与基线的比较结果 | HTTPS `fetch`，15 秒超时，`redirect: 'manual'`，重定向视为失败 | `PRIVATE-TOKEN: <token>`；令牌来自 `CredentialStore`，不使用环境变量兜底 | 请求 `projects/{namespace}%2F{repo}/releases?per_page=1`、`/repository/tags?per_page=100`、`/repository/branches?per_page=100`、`/repository/branches/{branch}`、`/repository/compare?from=<a>&to=<b>`（双向各一次，按 `commits` 长度算 ahead/behind，`compare_timeout` 视为未知）、`/user`（凭证校验）；GitLab 对无权访问的仓库返回 404，因此仓库级 404 只降级为「未找到」 |
| 主机寻址 | 支持 github.com、GitHub Enterprise Server、带数据驻留的 GitHub Enterprise Cloud、GitLab.com 与自建 GitLab | 由规范化的 `host` 推导 API 基地址；主机名含 `gitlab` 标签（如 `gitlab.com`、`gitlab.example.com`）判定为 GitLab | 同上，令牌只发往保存时指定的主机 | `github.com → api.github.com`；`*.ghe.com → api.<host>`；GitLab 主机 → `https://<host>/api/v4`；其他企业主机 → `https://<host>/api/v3` |
| 本机 git | 读取工作区版本与提交状态；按本地镜像创建时间用 `git reflog show` 推断历史检出 | `execFile('git', [...])`，参数数组、超时 | 使用本机已有凭证/SSH 配置 | `rev-parse`、`describe --tags --always --dirty`、`tag --points-at HEAD`、`remote get-url origin`、`status --porcelain`、`log -1` |
| 本机 Docker Compose / Docker | 发现 Compose 服务、运行状态、发布端口与依赖 | `docker compose ... config --format json`、`ps --all --format json`、`docker ps --format`；Compose 不可用时回退解析文件与 `docker ps` | 依赖本机 Docker 权限 | 服务名、镜像、状态、健康、退出码、端口映射、`depends_on`；容器实际端口写入 `ports`，Compose 声明的发布端口写入 `publishedPorts`；主服务地址与依赖服务状态进入快照 |
| 本机端口工具 | 枚举 TCP 监听端口与进程信息 | `lsof`（失败回退 `ss`）、`ps`，全部带超时 | 依赖本机进程可见性 | 端口、地址、PID、用户、运行时长、命令行、工作目录；与 `docker ps` 映射合并 |
| 本机 HTTP 服务 | 判断端口是否为 Web 服务 | 向 `127.0.0.1:<port>` 发 `GET /`，先 HTTP 后 HTTPS，550 ms 超时，`rejectUnauthorized: false` | 无 | 状态码、Server 头、页面标题；有应答即标记 `web: true` |
| DSH 宿主服务 | 路由注册与 UI 集成 | Host：`webServer.register`、可选 `workingDirectory`；Client：`slots`、`locale`、`uiWorkspace`、`workspaces` | 同进程插件上下文 | Host 注册 API 前缀；Client 注册槽位、读取语言、选择目录、创建更新对话 |

除上述本机命令、GitHub / GitLab API 与本机端口探测外，没有其他外部服务或遥测上报。

## 6. 部署与基础设施（Deployment & Infrastructure）

- 部署环境：作为 DSH 插件运行在用户本机的 DSH Host Node.js 进程内；浏览器端由 DSH Web 客户端加载。仓库内没有独立服务器入口或守护进程配置。
- 分发方式：`package.json` 声明为私有包 `@a19q/local-server-panel`（`private: true`），通过 `dsh.bundle.patch` 指向 `cordis.patch.yml`，以 `insert` 条目注册插件；`dsh.client` 声明 `platform: web`、`immediately: true`，并注入 `@deepseek-ai/dsh-client-locale`、`dsh-client-ui-layout`、`dsh-client-ui-settings`、`dsh-client-ui-sidebar`、`dsh-client-ui-workspace`、`dsh-client-ui-conversation`。包只以 GitHub Release 的 tgz 附件分发，不发布到 npm registry。
- 关键运行资源：无需独立数据库或容器；依赖宿主提供的 Web 服务器；运行期会启动短生命周期的 `git`、`docker`、`lsof`、`ss`、`ps` 子进程。
- CI/CD：`.github/workflows/test.yml` 在 push 到 `main`、PR 与手动触发时，用 Ubuntu/macOS 与 Node 20/22/24 矩阵执行 `npm ci`、`npm test`、`npm run lint`、`npm run format:check`。仓库没有 Dockerfile 或部署脚本。
- 配置与密钥管理：无配置文件模板；通过环境变量 `DSH_HOME`、`DSH_LOCAL_SERVER_PANEL_DATA_FILE`、`DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE` 调整路径，兼容旧变量 `DSH_DEPLOYMENT_DATA_FILE`、`DSH_DEPLOYMENT_CREDENTIALS_FILE`；`GITHUB_TOKEN` / `GH_TOKEN` 仅作为 github.com 的兜底令牌。令牌以明文保存在私有权限文件中，没有外部密钥管理服务。
- 监控与日志：Host 使用 `console.info` / `console.warn` 输出迁移、初始化与请求失败信息；单次检查的 git/GitHub 操作记录随快照返回并在 UI 中展开查看；没有指标、追踪后端或持久化日志。

## 7. 安全考量（Security Considerations）

- 接口访问边界：所有路由只接受 loopback 客户端（`remoteAddress` 检查）、loopback Host 头、同源 Origin 与 `Sec-Fetch-Site: same-origin|none`；不匹配时返回 403。该机制阻止局域网访问与浏览器跨站请求，但不区分本机不同用户或进程。
- 凭证隔离：令牌只存在于 Host 侧 `CredentialStore`，任何 HTTP 响应只返回主机与时间元数据；项目快照与更新提示词不包含令牌；GitHub 请求遇到 3xx 直接失败，避免 Authorization 头被转发到其他源；错误详情用 `redact()` 去除令牌。
- 主机绑定：令牌按规范化主机保存，API 基地址由项目 `repoUrl` 重新推导，不使用项目上可能被篡改的 `host` 字段，令牌不会发往保存时指定主机之外的主机；环境令牌仅用于 github.com。
- 文件权限：数据目录 `0700`、凭证文件 `0600`；读取旧凭证后立即收紧权限；无效 JSON 会重命名为 `.invalid-<timestamp>` 备份，避免静默覆盖。
- 命令执行：所有本机命令通过 `execFile` 参数数组执行，不带 shell 拼接，并设置超时与输出上限；用户输入（仓库 URL、分支、路径、主机）在进入命令或网络请求前经过格式校验。
- 破坏性操作防护：停止端口需 UI 两次确认（3 秒窗口）；服务端再次枚举端口确认 PID 仍监听该端口后才发 SIGTERM；拒绝 `process.pid` / `process.ppid`；SIGKILL 仅在显式 `force` 且 SIGTERM 宽限期后使用；无权限时返回 403。
- 已知边界：令牌为明文，安全性仅依赖文件权限；接口没有额外身份认证，本机任意进程均可调用；端口探测使用 `rejectUnauthorized: false`，不校验证书；端口归属以扫描时刻为准。

## 8. 开发与测试环境（Development & Testing Environment）

- 运行时与依赖：Node.js `>=20.0.0`（ES modules，`"type": "module"`，见 `engines` 与 `.nvmrc`）；运行时零第三方依赖；浏览器端 `require('react')` 由 DSH 客户端运行时提供；开发期依赖 ESLint 与 Prettier。
- 本地启动：仓库没有独立的启动脚本或开发服务器入口，插件需在 DSH 环境中通过 `cordis.patch.yml` 的 bundle patch 加载；仓库未提供该加载命令的文档。
- 测试：使用 Node 内置测试运行器与 `node:assert/strict`，命令为 `npm test`（即 `node --test`，自动发现 `test/` 下的用例）。测试覆盖：
  - `test/api.test.js`：注入桩扫描器与临时存储，验证路由、请求体校验、loopback/Origin 防护与端口响应信封。
  - `test/core.test.js`：仓库 URL 解析、分支校验、版本匹配、凭证存储、ProjectStore、操作日志等。
  - `test/ports.test.js`：`lsof` / `ss` 解析、探测标题提取、停止进程、端口到项目关联。
- 代码质量工具：ESLint flat config（`eslint.config.js`，含 `eslint-config-prettier`）与 Prettier（`.prettierrc`）；`npm run lint`、`npm run lint:fix`、`npm run format`、`npm run format:check`。Markdown 由 Prettier 忽略，保持中文表格手写对齐。
- 常用验证命令：`npm test`、`npm run lint`、`npm run format:check`；手动验证需在 DSH 宿主中加载插件后访问面板。测试可通过 `DSH_DEPLOYMENT_DATA_FILE` / `DSH_DEPLOYMENT_CREDENTIALS_FILE` 等环境变量隔离数据路径。

## 9. 未来规划 / 路线图（Future Considerations / Roadmap）

当前仓库没有 TODO、路线图或计划变更文件，以下均为基于现有实现与 README 限制项提出的建议：

- 建议：拆分 `client.js`（约 4840 行）为视图组件、i18n 词典、格式化函数与样式模块，降低单文件维护与合并冲突成本。
- 建议：为客户端纯函数（分组、关联映射、提示词生成）补充可执行测试，目前测试只覆盖 Host 侧。
- 建议：将明文令牌改为系统钥匙串或加密存储，减少仅依赖文件权限的风险。
- 建议：端口能力可扩展 UDP 监听、容器级停止（`docker stop`）以及 Docker Desktop 代理进程的项目归属；当前只能停止宿主转发进程。
- 建议：为 HTTP 探测提供可配置的 TLS 校验与探测开关，避免对自签名服务静默降级，并减少访问日志噪声。
- 建议：为端口停止与项目变更增加结构化审计日志（本地持久化、可关闭），便于回溯误停进程。

## 10. 项目标识（Project Identification）

- 项目名称：local-server-panel（包名 `@a19q/local-server-panel`，侧栏入口 id `local-dev-server`）
- 仓库地址：<https://github.com/a19q/local-server-panel>
- 许可证：MIT（见 `LICENSE`）
- 主要联系人/团队：[待确认：仓库内无 CODEOWNERS 或维护者信息]
- 最后更新日期：2026-12-18

## 11. 术语表 / 缩略语（Glossary / Acronyms）

- **DSH**：运行本插件的宿主平台，提供 Web 服务器、UI 槽位、语言与工作区等服务；仓库未展开其全称。
- **bundle patch**：DSH 的插件装配描述，`cordis.patch.yml` 通过 `insert` 条目把本包注册为 host + client 双面插件。
- **本地部署（deployment）**：登记到面板的一个 GitHub 仓库与其本机检出目录的组合。
- **基线分支（commitBaseline）**：提交轴比较的基准分支，默认 `main`；用于计算部署提交落后或领先基线多少提交。
- **部署提交**：运行中的 Compose 主服务通过不可变镜像 ID 查询 `docker image inspect`，优先采用镜像 revision，其次解析镜像版本或标签。只有构建上下文属于项目且 Git 远端匹配时才按镜像创建时间推断，并通过 `update.commit.deployedCommitSource = reflog` 和可选的 `deployedBranch` 标记。无法定位时不回退到工作区 `local.commit`。未检测到 Compose 部署时沿用 Git 跟踪。
- **部署版本（deployed version）**：运行中的 Compose 主服务使用镜像版本或标签，不使用工作区标签替代；非容器部署沿用本地版本识别。
- **版本轴 / 提交轴**：两种更新判断维度——版本轴比较最新 release/tag，提交轴比较基线分支 HEAD 与部署提交。
- **部署服务**：项目卡将可选的 Compose 快照与端口扫描的关联结果合并，来源为 compose、process 或 docker。运行中的 Compose 服务优先按容器或端口匹配，其余监听项按 PID 或容器名分组。仅展示失败的 init 服务。缺少 Compose 且未匹配到监听项时显示「未发现运行中的服务」。
- **依赖服务**：主服务 `depends_on` 指向的 Compose 服务，或其余长驻服务；保存在快照 `running.dependencies` 中。
- **关联（association）**：端口到项目的映射，原因包括 `cwd`、`compose-port`、`docker`。
- **凭证（credential）**：按 GitHub 主机保存的一条令牌记录；只在本机存储，不返回页面。
- **面板（Panel）**：DSH `main` 槽位中的一个 UI 实例，本插件注册的 key 为 `local-dev-server`。

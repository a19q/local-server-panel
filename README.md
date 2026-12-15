# Local Dev Server · 本地开发服务器

DSH 主面板插件，把「本地部署版本跟踪」和「本机端口发现」合并成一个页面：左边看项目部署在什么版本、落后基线多少提交、依赖服务是否在跑；右边看本机正在监听哪些端口、哪些能打开、哪个进程占着它。

侧栏入口 id 为 `local-dev-server`（order `-10`），有项目可更新时图标右上角显示提示点。

## 功能

### 左栏：本地部署

- 项目卡折叠态显示头像首字母、项目名、状态徽标（可更新 / 已是最新发布 / 待检测 / 未配置本地目录 / 不属于任何版本）、GitHub 地址、本地路径，以及「更新」按钮和展开箭头。
- 首张卡默认展开，其余折叠；展开状态保存在 localStorage。每张展开的卡分为四个带：
  - **版本**：当前版本与最新版本；可更新时在版本旁标注目标版本，最新版本可跳转 GitHub 发布页。
  - **提交**：部署提交短 SHA、标签与「落后基线 N 个提交」等关系；基线分支下拉框来自 `GET /projects/branches`，选中即保存。
  - **详情**：运行地址（可点击打开）与依赖服务的状态 chip。
  - **页脚**：该项目最近一次检查的调用次数与最近一条操作（可展开操作日志）、「检查更新」、右侧「移除项目」（二次确认，不会删除文件或停止服务）。
- 「更新」会新建对话并填入更新提示词，插件本身不执行 git 或 Docker 命令。
- 「凭证」卡片按 GitHub 主机保存令牌。令牌只写入本机私有文件，保存后不再返回页面，也不会出现在项目数据和更新提示词里；可测试令牌额度并按主机删除。

### 右栏：本机端口

- 每 5 秒扫描一次 TCP 监听端口；只在面板被选中、页面可见且未暂停时轮询，切到其他面板或页面进入后台会自动停止，`visibilitychange` 恢复时补一次。
- 工具条提供三种分组方式：
  - **按项目**：优先使用接口返回的 `associations` / `service.projectId`；Host 未提供时按进程 `cwd` 是否位于项目 `localPath` 下兜底匹配。未关联的端口进入「其他端口」。
  - **按服务**：页面标题首段 → Docker 容器名 → 进程工作目录的项目名；都识别不出时进入「未识别服务」。
  - **按进程**：按占用端口的进程名归组。
- 过滤框匹配端口、进程、命令行、用户、工作目录、URL、页面标题和容器名；「仅 Web 服务」默认开启且不持久化。
- 端口分组默认折叠，点击组头展开；搜索时自动展开命中结果。端口列表在面板内独立滚动。
- 端口行含端口号、服务名、HTTP 状态徽标、仅本机/局域网可访问、URL、进程名、PID、运行时长、Server、监听地址、命令行，以及「打开」「复制」「停止」。
- **停止需要两步确认**：第一次点击变成「确认停止」，3 秒内再次点击才发送请求；超时自动取消，`Esc` 也可取消。若 SIGTERM 未生效，会提供「强制结束」（SIGKILL）。`self === true` 的 DSH 自身进程不渲染停止按钮。停止后立即强制重扫端口。
- 页脚只显示「当前筛选 N / M 个监听端口」。

### 顶部

面包屑「工作空间 / Local Dev Server」、标题与副标题、右上「更新于 HH:MM:SS」和刷新按钮。刷新会并行强制拉取项目快照与端口扫描，任一侧失败都不影响另一侧，错误通过 Toast 与对应区域的提示呈现。四张统计卡分别显示跟踪项目数、可更新项目数、Web 服务/监听端口数，以及可点击暂停/恢复的端口自动刷新状态。

页面为固定高度双栏布局：整页不滚动，左栏项目列表与右栏端口列表各自在容器内滚动，窗口变窄时降级为单列并由内容区滚动。

## 权限说明

- 读取已登记项目的本地 git 状态（版本、提交、分支）和 Docker Compose 信息（服务、发布端口、依赖）。
- 按需访问 `api.github.com` 或项目所属的 GitHub Enterprise 主机，查询发布、标签、分支和提交关系。每个令牌只发往保存时指定的主机；未配置令牌时使用 Host 环境中的 `GITHUB_TOKEN` / `GH_TOKEN`。
- 使用本机命令（`lsof` 或 `ss`、`ps`、可选的 `docker ps`）枚举监听端口，并对 `127.0.0.1` 上的端口做短超时 HTTP/HTTPS 探测。
- 在界面上完成两次确认后，向占用端口且 PID 与端口匹配的本机进程发送 SIGTERM；必要时发送 SIGKILL。DSH 自身进程一律拒绝。
- 不上传文件、对话或密钥；除上述 GitHub API 与本机探测外，不向外部发送数据。

## 数据文件

- 项目：`~/.dsh/local-server-panel/projects.json`
- 凭证：`~/.dsh/local-server-panel/credentials.json`（目录 `0700`，文件 `0600`，令牌明文保存，权限是唯一保护）
- 可用 `DSH_LOCAL_SERVER_PANEL_DATA_FILE` / `DSH_LOCAL_SERVER_PANEL_CREDENTIALS_FILE` 覆盖路径。
- 首次启动会尝试从旧 `deployment-manager` 目录迁移项目与凭证；迁移失败只记录日志，不阻塞启动。

## 接口

所有路由挂在 `/api/local-server-panel` 下：

- `GET /projects`、`GET /projects/branches`、`POST /projects`、`POST /projects/baseline`、`POST /remove`、`POST /refresh`
- `GET /credentials`、`POST /credentials`、`POST /credentials/remove`、`POST /credentials/test`
- `GET /ports?refresh=1`、`POST /ports/refresh`、`POST /ports/stop`

端口接口返回 `{ ok: true, data: { generatedAt, tool, services, totals } }`；项目与凭证接口直接返回快照对象。

## 限制

- Docker Desktop 的代理进程（`com.docker.backend`、`docker-proxy` 等）可能没有可用的 `cwd`，无法按工作目录关联到项目，可能落入「其他端口」；停止端口通常只停掉宿主转发进程，容器本身仍在运行。
- 只覆盖 TCP；UDP 监听不显示。端口归属以扫描时刻为准，进程刚重启时可能短暂显示旧 PID。
- 停止等同 `kill`：没有服务管理器托管时进程不会自动拉起；容器端口需要 `docker stop` 才会真正下线。
- 项目关联依赖 Host 返回的 `associations` / `service.projectId`，或客户端按 `cwd` 前缀兜底；不做镜像名、Compose 端口的客户端推断。
- 探测会向本机端口发一次 `GET /`，个别服务可能在访问日志留下记录。
- 移除项目只删除登记记录，不删除文件、不停止服务、不清理 Docker 卷。

## 文件

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 侧：路由、项目与凭证 API |
| `core.js` | 项目快照、GitHub 检查与本地检查 |
| `ports.js` | 端口扫描、HTTP 探测、停止进程 |
| `credentials.js` | 按主机的令牌存储 |
| `operations.js` | 操作日志 |
| `client.js` | Client 侧：侧栏图标与主面板（单文件、零依赖、`React.createElement`） |
| `locale/*.json` | 插件管理器标题与说明 |
| `icon.svg` | 插件图标 |

### 项目架构

- 项目架构文档见根目录 [ARCHITECTURE.md](ARCHITECTURE.md)；了解项目结构、技术栈、组件与数据流前先读它。

### 远程仓库开发约束

所有 git 操作用身份 a19q，不在就切换

#### 分支

如果当前在 main 分支，没有特定说明时，在最后提交代码完成任务时要创建新分支，然后创建pr 进行同步

#### commit

commit提交信息用英文

#### body

Pull Request 模板仅包含三个部分。请全部填写，注意下面提出的问题原文不要作为小标题

1.What this PR does / why we need it?

2.Does this PR introduce *any* user-facing change?

3.How was this patch tested?

Checklist 

testing 

- [ ] 运行 `npm test`，确认 API 路由、请求体校验、loopback/Origin 安全校验、项目与凭证存储、操作日志、端口解析与项目关联测试通过。
- [ ] 运行 `npm run lint` 和 `npm run format:check`。
- [ ] 涉及本机命令或 GitHub API 时，使用桩或 Mock 覆盖成功、超时、非零退出、空响应、格式错误和重定向失败路径，并确认敏感令牌不会出现在响应或错误信息中。
- [ ] 涉及文件存储或数据迁移时，使用隔离的临时路径验证原子写入、目录与凭证文件权限、无效 JSON 备份、旧数据迁移和重复执行行为。
- [ ] 涉及端口扫描或停止进程时，验证 `lsof` 失败后的 `ss` 回退、HTTP/HTTPS 探测、端口与项目关联、PID 重新校验及 SIGTERM/SIGKILL 防护。
- [ ] 涉及 `client.js` 或 DSH 集成时，在 DSH 宿主中手动验证侧栏入口、项目面板、凭证设置、端口刷新与筛选、项目操作、更新会话、中文/英文界面和页面可见性切换。
- [ ] 确认 GitHub Actions 的 Ubuntu/macOS 与 Node.js 20/26 矩阵全部通过。

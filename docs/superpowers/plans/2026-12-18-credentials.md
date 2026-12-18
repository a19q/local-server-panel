# GitHub 凭证管理实施计划

**目标**：凭证卡常显匿名余额，并直达 DSH 应用设置中的 Local Dev Server 页面。

**架构**：Host 独立查询 GitHub 匿名额度；浏览器复用现有凭证表单，注册到 DSH 应用设置的 `settings.section` 插槽，通过 `sidebar.settings` 的 store 打开对应页面。技术栈为 Node.js、React、DSH，沿用现有依赖和中英文词典。

**设计**：[凭证与匿名额度](../specs/2026-12-18-credentials-design.md)

## 约束与检查重点

保持凭证列表纯本地、令牌不回传；余额 0 与查询失败必须区分，已保存凭证和环境令牌都不能改变匿名查询身份。

## 实施步骤

- [x] 在 test/api.test.js 模拟 GitHub 返回值，运行 `node --test --test-name-pattern=anonymous test/api.test.js`，确认缺少额度接口时测试失败。
- [x] 在 index.js 实现 `GET /credentials/anonymous-rate-limit`，复用 `testCredentialToken('github.com', null, 'anonymous')` 的 rateLimit，重跑定向测试。
- [x] 在 client.js 将表单迁移到 DSH 应用设置 `settings.section`，点击凭证卡打开设置并切换到该页；单独刷新匿名次数，共享凭证状态保持面板数量同步。
- [x] 更新 README.md，运行 `npm test`、`node --check client.js`、`git diff --check`，核对卡片、设置页和失败降级显示。

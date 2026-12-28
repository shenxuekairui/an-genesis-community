# 参与 AN Genesis

先按 [README](README.md) 安装依赖并完成一次合成回放。数据库命令需要完整的 Git 工作树，建议在 `main` 的独立克隆里运行。以下命令从仓库根目录执行。

## 手动体验本机 Web 应用

使用干净的开发目录，不创建 `.env`，保持 `ELN_DEEPSEEK_MODEL` 和 `ELN_OPENAI_MODEL` 未设置。数据库由锁文件中的 Windows x64 版 PostgreSQL 提供，无需另装系统服务。

```powershell
npm run build:web
npm run db:start
```

首次启动空开发库时，在私密 PowerShell 7 终端中初始化一个本机测试账号。输入 12 至 256 个字符的独立测试口令，避免复用任何真实密码。下行会隐藏键盘输入并通过标准输入交给初始化脚本。

```powershell
Read-Host '测试口令' -MaskInput | node infra/local/account.ts init demo-user
```

看到 `Initialized synthetic account` 后启动服务。已有账号时跳过初始化。

```powershell
npm run api:web
```

服务仅监听本机，在 `main` 上使用 `https://localhost:8443`。开发证书为本机自签证书。仅使用能单独验证该开发证书的测试客户端，不要跳过证书警告或将证书加入系统信任库。若浏览器提示证书不受信，请使用 [完整回放](README.md#完整回放)，其临时浏览器会按本次证书公钥核验连接。

登录 `demo-user`，等到「已准备离线页面」后，粘贴一段合成观察并保存草稿。收到本机草稿回执后刷新页面，在「本机草稿」中重开，核对文字后再确认同步。

结束时先在服务终端按 Ctrl+C，再执行 `npm run db:stop`。开发库和原件保留在 `.local/pg17-dev`。下次启动时重用原账号，修改前端后重新执行 `npm run build:web`。切勿提交整个 `.local` 目录。

## 如何验证改动

| 命令 | 用途 |
| --- | --- |
| `npm run verify` | 类型检查、单元测试和默认前端构建 |
| `npm run build:web` | 构建带离线缓存的 Web 入口 |
| `npm run smoke` | 用 Playwright 检查开发预览和交互 |
| `npm run test:pg` | 独占测试库，重置合成数据并验证数据库行为 |
| `npm run e2e:first-path` | 在 Edge 中跑通关 AI 的完整流程 |

数据库测试串行执行。如默认测试端口被占用，可在当前 PowerShell 窗口设置 `$env:ELN_TEST_LOW_PORT='1'` 后重试。此设置仅切换测试端口，无法隔离同时写入的测试进程。

## 提交变更

1. 从最新 `main` 创建主题分支，尽量让一个改动解决一个具体问题。界面改动请说明复现步骤与窗口尺寸。
2. 使用合成样例补回归测试。涉及记录或同步时，说明断网、重开和重复提交的表现。新增数据库迁移请成对提交升级和回退文件，保留历史迁移。
3. 提交前运行 `git diff --cached --check` 并复核暂存范围。拉取请求中列明已跑命令、结果和未验证的平台。请勿上传真实科研资料、原始日志、凭据、证书私钥、签名文件或设备标识。

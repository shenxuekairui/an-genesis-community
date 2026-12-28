# 溯光·格物 · AN Genesis

一款可离线起草、能回看原件的电子实验记录本。把现场照片、零散笔记和测量值整理成实验记录，再将多次实验串成一条可复查的工作流。

[快速预览](#快速预览) · [完整回放](#完整回放) · [本地开发](CONTRIBUTING.md) · [Apache-2.0](LICENSE)

## 一张观察卡如何变成实验记录

假设你拍了一张蓝瓶和白瓶的观察卡。两组都静置了十分钟，室温没写。下周复查时，你想知道哪些是当时看见的，哪些只是下一次的计划。

| 阶段 | 可以做什么 |
| --- | --- |
| 采集 | 把原图和文字一起存为本机草稿，断网后仍可重开。恢复连接后确认同步，核对回执。 |
| 整理 | 分开记录两组观察，保留原始来源。缺失条件留空或标为未记录，把下次补测写进计划。 |
| 复查 | 搜索实验、查看修订，在工作流中固定引用版本，导出可在应用外阅读的 Markdown。 |

**当前为开发预览版。** 请使用合成资料，保留独立备份。Android 目录提供原生采集、离线存储与同步相关源码，未提供签名安装包或托管服务。AI 辅助整理默认关闭，候选内容需要人工核对。以下体验均无需模型密钥。

## 快速预览

使用 **Windows x64、PowerShell 7、Git for Windows、Node.js 24 和 npm 11**。在支持访问控制和硬链接的本地 NTFS 卷操作。首次安装依赖需要联网。

```powershell
git clone --branch main https://github.com/shenxuekairui/an-genesis-community.git
Set-Location an-genesis-community
npm ci --ignore-scripts --no-audit --no-fund
npm run dev
```

打开 [合成样例工作台](http://127.0.0.1:5173/?preview=sample)，切换七种保存状态，或点「查看差异」体验冲突提示。预览只展示界面，关闭后不会保留操作。按 Ctrl+C 停止。

## 完整回放

想确认草稿是否真的写入、原图是否能取回？安装 Microsoft Edge，确保 Git for Windows 附带 OpenSSL。在仓库根目录运行以下命令。

```powershell
npm run e2e:first-path
```

脚本构建离线 Web 应用，在本机启动隔离的 PostgreSQL 和 HTTPS 服务，自动创建合成账号，并用无头 Edge 回放。看到 `PASS 1` 至 `PASS 7` 且命令成功退出，即完成从离线保存、重开同步、跨会话核对原图到导出、恢复和换号隔离的验证。

此命令会重置 `.local/pg17-test` 中的测试库，结束时关闭临时服务。请勿与其他数据库测试并行运行。回放关闭 AI，覆盖浏览器流程。相机与设备升级仍需另做真机验证。

想亲手登录并保存一条合成记录，请看[开发环境、账号与测试](CONTRIBUTING.md)。

## 许可

项目原创代码采用 [Apache License 2.0](LICENSE)。第三方组件及其许可见[第三方声明](THIRD_PARTY_NOTICES.md)。

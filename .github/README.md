# 模板发包

在仓库根目录运行 `node .github/template.mjs --pack ../template-output 1.0.0`，校验并打包 HEAD 的项目文件。只排除 .github/。不改业务 package.json，禁止提交凭据和本地配置。修改分发范围时同步修改文件清单和归档规则。

首次由 npm 包管理员发布已验证的 tgz，并为当前官方库的 template.yml 配置 npm Trusted Publisher（GitHub Actions，无 environment）。合入 main 后，工作流对比 npm latest 中的模板文件清单哈希，有变化才提升 patch、发布和核对完整性。仅修改 .github/ 不触发发布。失败可从 main 手动重新运行工作流。

# 项目约定

本仓库是一个发布工具，不是应用。改代码前先读 `docs/DESIGN.md`，它是唯一的设计依据。

## 必须遵守

1. **流程顺序写在代码里**，不要写进 SKILL.md 让人或模型去串。
2. **会花钱、停服或删除的动作**必须先生成 plan，绑定账户、资源、影响与预估费用，再要求显式确认。
3. **凭据只由用户本人执行 `p7deploy auth` 写入 `~/.p7deploy/credentials.json`**，不提供命令行参数、不回显、不写日志。
   不管用户在终端、IDE 插件对话还是客户端里，都必须由用户自己执行这条命令；没有凭据就停下。
4. **镜像引用用唯一 tag + `pull_policy: never` + image ID 核对**，不要用 `repo@sha256:` 解析本地镜像。
5. **本地清理按 label 认领，远端清理按发布清单认领**，不要按 tag 前缀扫全机。
6. 平台固定 `linux/amd64`，是常量，不做成配置项。
7. 提交信息、代码注释、文档中不出现任何 agent 名称，也不写「由谁生成」。

## 不做

- 支持调用项目已有构建流程，把可验证的 Web 产物制成 linux/amd64 镜像；项目负责构建配置、依赖、应用测试与 CI；目标机只运行发布产物。
- 不在目标机上跑构建或 builder prune。
- 不支持宿主已有第三方反代（nginx/apache）时接入本工具。

## 验证

改动后至少跑：

```bash
for f in src/*.js src/commands/*.js src/providers/*/*.js; do node --check "$f" || exit 1; done
node bin/p7deploy --help
```

涉及远端行为的改动，要在真实主机上跑一遍 deploy 与 down，不要只看本地校验。

新增命令要同时在 `src/cli.js` 的 COMMANDS 和 `docs/DESIGN.md` 的命令集里登记。

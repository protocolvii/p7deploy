# p7deploy

把**已经构建好的镜像**发布到云主机（阿里云 ECS），配好域名与证书，之后能回滚、停启、下线、删除。

面向不懂云的用户：凭据准备好之后，剩下的由 agent 调 CLI 完成。

## 能做什么

| 阶段 | 命令 |
|---|---|
| 侦察现状 | `scan` |
| 开主机 / 看清单 / 删主机 | `host new` / `host ls` / `host rm` |
| 初始化（docker、网络、Caddy） | `bootstrap` |
| 部署 | `deploy` |
| 看状态 / 回滚 / 停启 / 下线 | `status` / `rollback` / `stop` / `start` / `down` |
| 彻底删除 | `rm --purge` |
| 清理本地镜像 / 远端旧发布 | `prune --local` / `prune --host` |

一条命令完成：上传镜像、起容器、写 Caddy 站点、创建解析、签发证书、HTTPS 验收。

## 不做什么

- 不构建镜像、不打包、不改代码
- 不管 CI/CD
- 不碰 DNS 之外的服务配置
- 不改用户自己写的站点文件、不删用户自己建的解析

## 安装

CLI 和 skill 是两个独立产物，装一个不会带来另一个。

```bash
# 1. CLI
npm i -g github:protocolvii/p7deploy

# 2. skill：取仓库里的 skills/p7deploy 整个目录
git clone --depth 1 https://github.com/protocolvii/p7deploy /tmp/p7deploy-src
mkdir -p .agents/skills
cp -r /tmp/p7deploy-src/skills/p7deploy .agents/skills/
rm -rf /tmp/p7deploy-src
```

放哪由客户端决定：

| 客户端 | 项目级 | 用户级 |
|---|---|---|
| Codex | `.agents/skills/p7deploy/` | `~/.agents/skills/p7deploy/` |
| Claude Code | `.claude/skills/p7deploy/` | `~/.claude/skills/p7deploy/` |

装完重启客户端才会被发现。

## 快速开始

```bash
p7deploy auth                  # 自己填 AccessKey，只写一次
p7deploy scan                  # 看有什么域名、主机、区域
p7deploy host new              # 只出计划，确认后加 --yes 才创建
p7deploy bootstrap --host H    # 准备好运行环境
p7deploy deploy --host H --image myapp:tag --app myapp
```

- `host new` 默认只打印计划（规格、区域、预估费用），同意后加 `--yes` 执行
- 容器已在运行时，`deploy` 也先出计划，确认后带 `--approve-plan <token>` 执行
- `deploy` 不传 `--domain` 会生成 `<6位>.<你的主域>` 并记住它，前提是账号里有可用域名；已记住的域名优先复用

## 前置要求

- Node.js >= 20（只在本地/CI 跑，不装到目标机）
- 目标机 `linux/amd64`，Ubuntu 24.04
- 应用镜像监听 `0.0.0.0:8080`（不能只监听 `127.0.0.1`）
- 阿里云 AccessKey，具备 ECS / VPC / DNS 权限

## 文档

- `skills/p7deploy/SKILL.md` — agent 用的完整操作指南
- `docs/DESIGN.md` — 设计依据与决策记录
- `docs/providers/aliyun.md` — 阿里云接口、参数与已知坑
- `p7deploy <命令> --help` — 该命令的全部参数

## 状态

15 条命令均已实现，并在真实阿里云环境完成端到端验证：开机器、部署、HTTPS、换域名、回滚、下线、清理、多应用共存、多用户应用名冲突。

# p7deploy

p7deploy 是面向支持 Agent Skills 的客户端的阿里云发布技能。装好后，在项目里说「帮我上线这个镜像」，客户端就会调用 p7deploy CLI，把本地已有或由项目构建的 Docker 镜像发布到 ECS，并配置域名和 HTTPS。也可以用它查看发布状态、回滚或下线。

## 安装

本项目 CLI 支持 Node.js 20 或更高版本。使用 `npx skills add` 安装技能时，需要 Node.js 22.20 或更高版本。在要发布的项目目录运行以下命令，并在技能安装提示中选择你使用的客户端。

```bash
npx skills add https://github.com/protocolvii/p7deploy --skill p7deploy
npm install -g github:protocolvii/p7deploy
p7deploy --help
```

第一条安装技能，第二条安装技能调用的 CLI。

## 使用

准备好本地 Docker，应用须监听 `0.0.0.0:8080`。首次使用前，请本人在终端运行 `p7deploy auth`，交互录入具备 ECS、VPC 和 DNS 权限的阿里云凭据。

> 帮我把本地镜像 `myapp:tag` 上线到阿里云，域名用 `app.example.com`。

`p7deploy deploy --host 203.0.113.10 --app shop --build` 可在当前项目中构建后发布。

花钱、停服或删除需要先查看计划并明确确认，其余步骤自动执行。

## 仓库结构

- [`skills/p7deploy/SKILL.md`](skills/p7deploy/SKILL.md) 定义技能的触发场景和 CLI 使用约定。
- [`src/`](src/) 和 [`bin/p7deploy`](bin/p7deploy) 是技能调用的 CLI 实现与入口。

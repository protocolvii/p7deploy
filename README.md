# p7deploy

把一个已经构建好的镜像发布到云主机（ECS/VPS），配好域名与证书，并管理它的启停与删除。

面向不懂云的用户：装好账号和凭据之后，剩下的由 agent 驱动完成。

## 当前状态

- 方案定稿：`docs/DESIGN.md`（v0.3.1，经四轮只读评审收敛）
- CLI 骨架：`bin/p7deploy` 可运行，命令分发与 `--help` 可用，业务命令尚未实现
- 已支持的云厂商：`aliyun`（规划中）

## 边界

只做「镜像已就绪 → 域名可访问」。构建、打包、测试、CI 在项目自己那边。

## 用法

```bash
node bin/p7deploy --help
```

作为 agent 技能时读 `SKILL.md`；Codex 从 `.agents/skills/p7deploy` 发现。

## 目录

```
bin/p7deploy            CLI 入口
src/cli.js              命令分发
src/commands/           各命令实现（待写）
src/providers/          云厂商适配（aliyun 待写）
docs/DESIGN.md          完整设计
docs/providers/         各云的 API 与坑
templates/              Dockerfile / compose / Caddyfile 模板
SKILL.md                技能本体（只做路由，不含步骤）
```

## 设计要点

- 顺序由 CLI 保证，不由模型串。
- 状态落盘：主机侧 `/srv/.p7deploy/host.json`，项目侧 `.p7deploy/state.json`。
- 发布两阶段提交：候选包验收通过才移动 `current` 指针。
- 镜像引用用唯一 tag + `pull_policy: never`，核对 image ID；不用 `repo@sha256`。
- 会花钱的动作先出 plan，用户批准后执行。
- 本地与远端清理分开认领：本地按 label，远端按发布清单。

---
name: p7deploy
description: "Use when shipping a built image to a cloud host."
---

# p7deploy

把已构建的镜像发布到云主机，配域名与证书，并管理其生命周期。
全流程规范见 `docs/DESIGN.md`；云厂商差异见 `docs/providers/<cloud>.md`。

## 边界

只做「镜像已就绪 → 域名可访问」。构建、打包、测试、CI 属于代码侧，不在这里。

## 三条硬规则

1. **编排在 CLI，不在 skill。** skill 只说「跑哪条命令、跑完看什么」，不描述步骤顺序。
   skill 之间没有可靠的调用机制，多步流程必须由代码保证顺序。
2. **花钱或停服的动作先出 plan。** 绑定账户、资源、影响与预估费用，用户批准这一份 plan 后才执行；
   不要用一个泛化的 `--yes` 代替确认。
3. **凭据只由用户本人在终端输入。** `p7deploy auth` 交互读取、不回显、不落 shell history；
   agent 不代跑。用户若在对话里直接贴出 AK，不回显、不落盘，提示立即撤销并重建。

## 常用入口

- `p7deploy scan` — 读现状，输出「可复用 / 需补 / 待定」三类结论
- `p7deploy host new --provider aliyun` — 先出 plan 再创建
- `p7deploy bootstrap --host H` — 网络、docker、caddy 就绪
- `p7deploy deploy --host H --image I` — 上传、起容器、配站点、验收
- `p7deploy status | rollback | stop | start | down | rm --purge`
- `p7deploy prune --local` — 清本地镜像与构建缓存

## 验收判据

容器 running + image ID 匹配 + `/` 返回 200 + 一个深路由返回应用内容，且 `releases/current` 已提交。

容器 Up 不算上线；`caddy reload` 成功不算证书已签发。

## 更多

- 设计细节与修订记录：`docs/DESIGN.md`
- 云厂商差异（API、权限、坑）：`docs/providers/aliyun.md`
- 命令、参数与退出码：`p7deploy --help`

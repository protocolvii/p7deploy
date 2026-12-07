---
name: p7deploy
description: "用 p7deploy 将本地已有或由项目构建的 Docker Web 镜像发布到阿里云 ECS，配置域名和 HTTPS。用户说「帮我把这个上线」「部署到阿里云」「发布到服务器」「买台服务器放上去」「绑域名」或「换域名」时使用。Use when shipping a built web image to a cloud host with a domain, or when asked to go live, deploy to Alibaba Cloud ECS, set up a server for a Docker image, or attach or change a domain."
---

# p7deploy

本技能调用 `p7deploy` CLI，将本地已有或由项目构建的 Docker 镜像发布到阿里云 ECS，配置域名和 HTTPS，并管理发布的生命周期。

命令和参数：每条命令的完整参数用 `p7deploy <命令> --help` 查。

## 何时用

- 用户说「上线 / 部署 / 发布到服务器 / 买个服务器放上去 / 绑个域名」
- 手里有构建好的镜像，或者项目能构建出镜像
- 需要 HTTPS、需要能回滚、需要以后能下线

## 何时不用

- 只要本地预览 → 用 `docker run`
- 要 CI/CD 流水线、自动测试、构建产物管理 → 那是代码侧的事
- 目标不是阿里云 → 当前只有 aliyun provider
- 要部署的是集群、K8s、数据库 → 不在范围内

## 边界

有镜像用 `--image`，没有就加 `--build`。零配置只支持静态站点和 SPA，SSR 与服务端项目要自带 Dockerfile。

## 环境前置

开始推进前先检查 `docker info` 能否成功并返回服务端信息，以及 `p7deploy --help` 能否显示命令列表。缺 Docker 时，按平台给出安装命令并征得用户同意后再装。macOS 已有 Homebrew 时用 `brew install --cask docker-desktop`，Windows 用 `winget install --exact --id Docker.DockerDesktop`，Ubuntu 用 `sudo apt update`、`sudo apt install docker.io` 和 `sudo systemctl enable --now docker`。其他 Linux 发行版按对应的软件包管理方式处理。Docker 已安装但检查失败时，先检查服务状态和当前账号的访问权限。缺 CLI 时，给出 `npm install -g github:protocolvii/p7deploy`（需要 Node.js 20+）。两项检查通过后再继续。

在项目目录运行 `npx skills add https://github.com/protocolvii/p7deploy --skill p7deploy` 后，以安装输出为准查看所选客户端的技能目录（通用路径为 `.agents/skills/p7deploy/SKILL.md`），用 `npx skills list` 核对 `p7deploy` 并确认当前客户端能在项目中发现该技能。

## 开始前必须问清四件事

1. **镜像来源**（已有本地 `linux/amd64` 镜像或当前项目构建）
2. **有没有阿里云 AK**（没有就停，见下）
3. **用哪台主机**（已有 / 新开）
4. **域名怎么来**（自动生成 / 用户指定 / 不用域名）

用户答不出来时给默认：新开一台 Ubuntu 24.04 x86 主机，自动生成子域名。默认使用 `small`（2 核 2 GiB），仅在用户明确要求更大时选择 `medium`（2 核 4 GiB）或 `large`（2 核 8 GiB）。

## 凭据：没有就停

**没有凭据时立刻停下，让用户自己执行：**

```
p7deploy auth
```

- 不管用户在终端、IDE 插件对话还是客户端里，**都必须由用户自己执行这条命令**，凭据写入家目录的 `~/.p7deploy/credentials.json`，读取也只使用此文件
- 不要代跑、不要索要、不要在对话里接收 AK 文本
- 用户把 AK 贴进对话时：不回显、不落盘、提示立即撤销重建
- 不要用环境变量绕过它

`scan` 报「没有凭据」时，走的就是这条路径。

## 怎么推进

不要照搬固定步骤。先看用户手上已有什么，再决定跑哪条命令；每跑一条先读输出，再决定下一步。

| 用户的情况 | 先跑 | 然后 |
|---|---|---|
| 从零开始 | `scan` | `host new --bootstrap` → `deploy` |
| 已经有主机 | `host ls` | 没初始化过先 `bootstrap`，再 `deploy` |
| 已部署，要更新版本 | `deploy` | 看验收结果 |
| 要换域名 | `deploy --domain <新域名>` | 旧解析会尝试撤销，仅限工具自己创建的那些 |
| 要回退 | `status` | `rollback` |
| 暂时不用 | `down` | 保留数据与发布记录 |
| 彻底不要了 | `rm --purge` | 连数据一起删，不可恢复 |
| 停机或释放主机 | `host rm`（停机）或 `host rm --released`（释放） | 先确认计划，主机上还有项目时拒绝执行 |

`scan` 只读，任何时候都可以先跑一遍。

### 上手示例

- **「我就有个 `shop:prod-a1b2c3` 镜像，帮我上线。」** → 用 `docker image inspect --format '{{.Os}}/{{.Architecture}}' shop:prod-a1b2c3` 确认镜像存在且是 `linux/amd64`。用 `p7deploy scan` 查看账号里有哪些主机和域名，据此和用户确认用哪台主机、怎么选域名。缺凭据就停下来请用户本人执行 `p7deploy auth`。如果用户选新开主机，按下文的计划确认规则处理。
- **「我已经有台 ECS，公网 IP 是 `203.0.113.10`，把 `shop:prod-a1b2c3` 放上去，域名用 `shop.example.com`。」** → 用 `p7deploy host ls` 核对已知主机。主机需要初始化时，用 `p7deploy bootstrap --host 203.0.113.10` 做接入检查。需要初始化变更时，按下文规则确认计划。主机已就绪且域名可用时，用 `p7deploy deploy --host 203.0.113.10 --app shop --image shop:prod-a1b2c3 --domain shop.example.com` 发起发布。
- **「上次部署的商城，版本不变，域名换成 `store.example.com`。」** → 从项目档案确认原主机、应用名和镜像引用。比如用 `p7deploy status --host 203.0.113.10 --app shop` 核对当前发布，确认本地镜像 ID 与当前版本一致。新域名符合下文规则时，用 `p7deploy deploy --host 203.0.113.10 --app shop --image shop:prod-a1b2c3 --domain store.example.com` 发起换域名。若 CLI 返回停服计划，等用户明确同意后再确认执行。

### 需要确认的动作

花钱、停服或删除需要先确认计划。`bootstrap` 自动执行只读预检，涉及初始化变更时，用户确认计划后带 `--approve-plan <token>` 重跑。
**把计划里的账户、资源、影响和预估费用讲给用户，等他明确同意，再按命令提示的方式确认执行。** 不要自己批准。

- 用日常用语说明会新增什么、会不会多花钱、预计多久。需要用户亲手执行时，再提供含 `--approve-plan` 的完整命令。
- **确认请求要单独占一行、一眼能看懂**，例如「需要你确认：创建 1 台 2 核 2 GiB 主机并完成初始化，约 0.289 元/小时，确认后我就开始」。不要把确认夹在长段落的第三句里，用户会漏看并以为流程卡住了。
- 从零开始时使用 `host new --bootstrap`。新建与初始化合在同一份计划里，用户只需确认一次。
- 开主机、初始化、构建和部署期间，每隔一段时间给用户报一行进度。拿到公网 IP 后，用 `status --host <ip>` 轮询主机状态，结合命令输出说明当前在开主机、装 Docker、拉镜像、构建还是部署。验收结束后主动报告结果和访问域名。

### 主机规格与命名

默认使用 `small`（2 核 2 GiB），仅在用户明确要求更大时选择 `medium`（2 核 4 GiB）或 `large`（2 核 8 GiB）。区域默认上海。
一台机可以跑多个应用，不需要一个应用一台机。

**主机名不要用项目名。** 一台主机上可能跑多个应用，名称要能长期存在：不传 `--name` 时工具自动生成 `p7-` 加 6 位随机十六进制。只有在复用已有主机、用户明确给出名字时才传 `--name`。

## 验收判据（不要放宽）

1. 容器处于 `running` 状态，镜像 ID 与本次发布一致。
2. 容器内首页 `/` 返回 2xx 或 3xx。需要额外检查某条站内路由时，给 `deploy` 或 `rollback` 传入 `--deep-route <path>`，按相同的状态码规则验收。
3. 有域名时，DNS 解析包含目标 IP，证书已签发。公网 HTTPS 首页使用 GET，每跳核对目标 IP，允许最多 5 次同源 HTTPS 重定向，最终返回 2xx。无域名时，从目标机直连容器首页，要求返回 2xx 或 3xx。
4. `releases/current` 已提交。

`rollback` 核对容器运行状态、镜像和容器内路由，容器验收通过后更新 `releases/current`，有域名时随后核对 DNS 是否解析到目标 IP，并验收公网 HTTPS。公网验收失败时返回退出码 3，保留已回退版本。

## 域名规则

- **自动生成**：`<6位随机>.<主域>`，生成前查重，撞了就换，生成后记住，重跑复用
- **用户指定**：`--domain foo.example.com`，主域必须在账号里
- **换域名**：直接带新 `--domain` 重新部署，旧记录自动撤销
- **用户自己建的解析**：工具只登记不拥有，`down` 和换域名都不会删它
- **冲突**：目标域名已有指向别的 IP 的记录时直接拒绝，不覆盖
- **备案**：本工具不检查备案，未备案由用户自行处理

## 应用名归属

同一台机上应用名唯一。每个安装有自己的 owner id：

- 第一次部署写入 `/srv/<app>/owner.json`
- 别的安装部署同名应用会被拒绝（`已由另一个部署端占用`）
- 确认要接管才加 `--force`

## 常见失败与处理

| 现象 | 原因 | 处理 |
|---|---|---|
| `status` 显示「已就绪，无应用」 | 主机已准备好，应用尚未部署 | 正常，可以继续部署 |
| `本地镜像必须是 linux/amd64` | 在 Apple Silicon 上构建成了 arm64 | 用 `--platform linux/amd64` 重新构建 |
| `已有不同的 A 记录` | 域名指向别的主机 | 换域名，或确认后到控制台改那条记录 |
| 换电脑开主机，或云端导入 Ed25519 失败 | 每台电脑使用自己的 SSH 密钥，部分区域可能不接受 Ed25519 | 无需搬私钥，工具会自动生成并导入。若区域不支持 Ed25519，可在阿里云控制台导入 RSA 公钥，并用对应私钥登录主机 |
| SSH 提示主机指纹已变化 | 公网 IP 曾分给其他机器，本地 `known_hosts` 还留着旧指纹，`accept-new` 会拒绝连接 | 核对目标机指纹，执行 `ssh-keygen -R <ip>` 后重试 |
| `有一次未完成的发布` | 终端超时或 Ctrl-C 中断部署，残留的候选标记挡住后续发布 | 确认上次发布已停止，先用 `deploy --forget-candidate` 查看计划，用户明确同意后带 `--approve-plan <token>` 重跑 |
| `scan` 报「列表不完整」 | 分页查询失败或达到页数上限，该类资源只取到部分结果 | 复用判断按不完整处理。列表中没找到资源时，先核实该资源是否存在 |
| `没有更早的成功发布` | 只有一个验收成功的版本 | 正常，不能再回滚 |
| 验收失败，HTTPS 502 | 应用只在 127.0.0.1 或非 8080 端口监听 | 镜像改听 `0.0.0.0:8080` |
| `无法探测 Docker Hub` | 目标机出网受限 | 工具会尝试镜像站和本机传输；缺口径时可能停下来让你确认 |
| 证书签发慢 | DNS 还没生效 | 等 1–2 分钟重试；长期不通查解析 |
| 机器恢复后访问异常 | 停机再启动后公网 IP 可能变 | 旧记录仍指向旧 IP 时会先报解析冲突，需先改或删那条记录，再 `deploy` |

## 镜像契约

应用镜像必须满足：

- 架构 `linux/amd64`
- 监听 `0.0.0.0:8080`（**不能只监听 127.0.0.1**，否则 Caddy 从另一个容器连不上）
- 不依赖外部挂载才有内容
- 无状态；需要持久化的写 `/app/data`（映射到 `/srv/<app>/data`）

## 退出码

`0` 成功 · `2` 需要用户操作或决定 · `3` 可重试失败 · `4` 需人工恢复

拿到 `2` 不要原样重试，先看提示要用户做什么。

## 自检

`description` 现在说明本地 Docker Web 镜像发布到阿里云 ECS 的用途，并覆盖中英文的上线、部署、准备服务器和绑定或更换域名请求。选用这些词是为了匹配用户描述目标时的常用说法，同时用 Docker 镜像和 ECS 明确适用范围。上手示例覆盖只有镜像、已有 ECS、保持版本只换域名三种情况。

# p7deploy 设计

## 范围

p7deploy 将 Web 镜像发布到云主机，并验收部署结果。既可以用 `deploy --image <ref>` 发布本地已有镜像，也可以用 `deploy --build` 调用项目现有构建流程，将产物制成镜像后发布。项目负责构建配置、依赖管理、应用测试与 CI。目标机只运行发布产物，构建与构建缓存清理在本地进行。

一台主机可以运行多个应用。每个应用有独立的 Compose 项目和数据目录。Caddy 根据请求域名选择站点，将流量转发给对应应用。已有 nginx 或 Apache 等第三方反向代理的主机不支持接入。

## 镜像与构建

镜像平台固定为 `linux/amd64`。应用在容器内监听 `0.0.0.0:8080`，容器应可随时重建，需要持久化的数据写入 `/app/data`。发布使用唯一 tag 引用目标机上的镜像，Compose 设置 `pull_policy: never`，启动前核对 tag 对应的 image ID，验收时核对运行容器的 image ID。

构建依次选择 `--dockerfile` 指定的文件、`./Dockerfile`、`./build/Dockerfile`。找不到 Dockerfile 时，尝试识别零配置静态站点。静态站点可使用现有产物，或运行项目已有的构建脚本，再用生成的容器模板提供静态服务。构建完成后本地起临时容器，通过 HTTP 检查应用是否可访问。生成模板还检查缺失的静态资源是否返回 404。自检失败时提供失败 URL 与容器日志。

## 主机与确认

`scan` 只读查询账号可见的域名和主机资源。`host new` 查询可用区库存，选择 Ubuntu 24.04 x86_64 镜像及可用实例规格。目标档位为 `small`（2 核 2 GiB，默认）、`medium`（2 核 4 GiB）、`large`（2 核 8 GiB），实际规格以计划为准。新实例和系统盘按量计费，公网按流量计费，出带宽峰值为 100 Mbps。`host ls` 读取本地清单。主机操作按照账号、区域和实例 ID 核对资源。

花钱、停服或删除资源的操作需先查看计划，再传入 `--approve-plan <token>`。计划标明账号、资源、影响及预计费用。执行时重新查明当前计划并校验令牌。无需这些确认的步骤自动执行。`host new` 和 `host rm` 中的 `--yes` 只生成计划，即使同时传入令牌也一样。

新建主机在计划阶段准备本机 SSH 密钥并记录新建或恢复公钥的变更。仅缺公钥时从原私钥恢复。按区域分页查询云端密钥对，优先按归一化的 MD5 公钥指纹复用。确认后才导入缺失的密钥对，默认名为 `p7-deploy`，同名被占用时加上公钥 SHA-256 指纹的前 8 位十六进制字符。创建实例使用实际解析出的密钥对名称。

`host rm` 默认普通停机，保留磁盘且继续计费。`--released` 停机并释放实例，磁盘按各自的随实例释放设置处理。两种操作完成后都会移除本地主机登记。停机和释放前通过 SSH 检查运行中的容器（排除 `p7-caddy`）、`/srv/` 应用目录及 Caddy 站点文件。存在远端项目痕迹或本地登记项目时须先逐个撤下或清除项目。SSH 无法连接时，仅在计划明确列出风险且通过 `--force` 批准时继续。关机最多等待 90 秒确认状态为 `Stopped`。释放遇到实例状态类错误时退避重试，并在确认实例查不到后更新清单。

`bootstrap` 自动执行只读预检。需要安装软件、准备网络或 Caddy 时，输出变更计划并以退出码 2 结束。带 `--approve-plan <token>` 重跑会重新预检，计划一致才执行。已经就绪时直接报告结果。

`host new --bootstrap` 将新建主机和初始化合并为一份计划。确认后等待 SSH 就绪，再按同一份计划执行初始化。初始化没有额外资源或许可费用，下载可能产生流量。复用已有主机时忽略 `--bootstrap` 并提示。

`bootstrap` 按固定的 linux/amd64 manifest digest 拉取 Caddy 镜像。Docker Hub 和 `--mirror` 指定的镜像站使用同一 digest。本机拉取并传输时也在目标机校验加载结果。创建容器前，镜像 ID 或 RepoDigests 须匹配期望 digest，启动时禁止拉取。复用已有 `p7-caddy` 容器时提示镜像来源未校验。

## 目录与归属

| 位置 | 用途 |
| --- | --- |
| `/srv/.p7deploy/lock` | 序列化主机上的发布状态变更 |
| `/srv/<app>/owner.json` | 记录维护该应用的本地安装标识 |
| `/srv/<app>/docker-compose.yml` | 应用当前使用的 Compose 配置 |
| `/srv/<app>/data` | 挂载到容器的 `/app/data` |
| `/srv/<app>/logs` | 应用日志目录 |
| `/srv/<app>/dns.json` | DNS 记录与归属登记 |
| `/srv/<app>/releases/<版本>/` | 版本配置、镜像 ID、站点配置和提交标记 |
| `/srv/<app>/releases/candidate` | 进行中的发布标记 |
| `/srv/<app>/releases/current` | 已提交的当前版本指针 |
| `/etc/caddy/sites/<app>.caddy` | Caddy 站点配置 |

本地安装标识写在 `~/.p7deploy/owner.json`。应用已有不同归属时，`deploy` 默认中止，`--force` 可显式接管。主机操作要求本地清单的 `createdBy` 为 `true`。释放还核对 `/srv/.p7deploy/host.json` 的 `created_by` 为 `true`。新建主机通过 cloud-init 写入远端归属清单。SSH 无法连接时，`--force` 允许以本地归属继续执行。DNS 只删除登记了 `created: true` 且重新核对匹配的记录，复用的解析保留。本地镜像清理以有效的 `p7deploy.app` label 为归属依据，跳过未标记镜像。远端镜像清理以发布清单为归属依据，并检查镜像是否仍被引用。

## 发布与恢复

部署检查应用归属、候选状态和现有服务，按需取得确认。镜像经 SSH 传到目标机或复用经核验的镜像。随后保存版本配置，登记候选版本并启动容器。有域名时配置 Caddy 站点，并按需管理 DNS。验收核对容器处于 `running` 状态且镜像 ID 与发布一致。容器内首页 `/` 须返回 2xx 或 3xx，传入 `--deep-route <path>` 时按相同规则额外检查该站内路由。有域名时检查 DNS 是否解析到目标 IP，并用 GET 检查公网 HTTPS 首页。允许最多 5 次同源 HTTPS 重定向，每跳核对目标 IP，最终须返回 2xx 并通过 TLS 证书校验。无域名时，从目标机直连容器首页，要求返回 2xx 或 3xx。

验收通过后写入版本的 `committed` 标记，以原子移动更新 `current` 指针，再移除候选标记。未完成的候选在 30 分钟内阻止新的发布操作，超过 30 分钟的有效候选标记可自动清除。确认对应发布已经停止后，也可用 `deploy --forget-candidate` 查看并批准删除候选标记。此操作仅清除标记。回滚从带 `committed` 标记的历史版本中选择目标，核对容器运行状态、镜像 ID 和容器内首页。传入 `--deep-route <path>` 时额外检查该路由，容器验收通过后更新 `current`。有域名时沿用部署的公网验收规则检查目标版本的域名，DNS 与 HTTPS 分别轮询，预算各为 60 秒。公网验收失败时返回退出码 3，保留已更新的 `current`。

`status --host <ip>` 只读查询 SSH 连通性、Docker 版本与服务状态、Caddy 容器状态、80/443 端口占用和应用发布记录。带 `--app` 时查询指定应用。

`stop` 暂停应用，`start` 恢复运行。`down` 撤下站点并停止容器，保留恢复所需的清单与数据。`rm --purge` 删除应用数据、部署配置及符合归属条件的 DNS 记录。

## 凭据

用户本人在终端运行 `p7deploy auth`，使用输入的 AccessKey 和可选 STS Token 调用 DescribeRegions 验证，通过后写入家目录的 `~/.p7deploy/credentials.json`，文件权限为 `0600`。工具只从该文件读取凭据。缺少凭据时，请由用户本人运行 `p7deploy auth`。

## 命令与参数

通用参数为 `--provider <aliyun>` 与 `--json`。各命令可用 `--help` 查看参数。

| 命令 | 参数 |
| --- | --- |
| `auth` | 终端录入 AccessKey |
| `scan` | `--region <id>` |
| `host new` | `--region <id>`、`--zone <id>`、`--name <name>`、`--spec small\|medium\|large`、`--bootstrap`、`--approve-plan <token>`、`--yes` |
| `host ls` | 通用参数 |
| `host rm <name\|id>` | `--stopped`、`--released`、`--force`、`--approve-plan <token>`、`--yes` |
| `bootstrap` | `--host <ip>`、`--user <name>`、`--key <path>`、`--mirror <url 或 prefix:url>`、`--approve-plan <token>` |
| `deploy` | `--host <ip>`、`--image <ref>` 或 `--build`、`--dockerfile <path>`、`--context <dir>`、`--tag <tag>`、`--env <name>`、`--build-timeout <seconds>`、`--app <name>`、`--domain <fqdn>`、`--base-domain <zone>`、`--no-dns`、`--deep-route <path>`、`--approve-plan <token>`、`--forget-candidate`、`--force` |
| `status` | `--host <ip>`、可选 `--app <name>` |
| `start` | `--host <ip>`、`--app <name>` |
| `rollback` | `--host <ip>`、`--app <name>`、`--deep-route <path>`、`--approve-plan <token>` |
| `stop`、`down`、`rm --purge` | `--host <ip>`、`--app <name>`、`--approve-plan <token>` |
| `prune --local` | `--apply`、`--approve-plan <token>` |
| `prune --host <ip>` | `--app <name>`、`--apply`、`--approve-plan <token>`、`--keep <n>` |

## 已知限制

- 复用已有 `p7-caddy` 容器时只提示镜像来源未经校验。需要校验时，先删除该容器，再运行 `bootstrap` 重建。
- SSH 首次连接使用 TOFU，自动记录目标机指纹，之后指纹变化会拒绝连接。换机或复用公网 IP 时，执行 `ssh-keygen -R <ip>` 清除旧记录。
- 公网验收要求从本机查询 DNS 能解析到目标机真实 IP。使用 fake-ip 代理时，工具优先用 DoH 查询，HTTPS 按目标 IP 直连。
- `deploy --build` 自检日志中的「15 秒」是读取 `docker logs` 的超时。自检的整体探测预算约为 75 秒（30 次 ×（2 秒超时 + 0.5 秒间隔））。

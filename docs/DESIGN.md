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

`host rm` 默认普通停机，保留磁盘且继续计费。`--released` 停机并释放实例，磁盘按各自的随实例释放设置处理。两种操作完成后都会移除本地主机登记。停机和释放前通过 SSH 检查运行中的容器（排除 `p7-caddy`）、`/srv/` 应用目录及 Caddy 站点文件。存在远端项目痕迹或本地登记项目时须先逐个撤下或清除项目。SSH 无法连接时，仅在计划明确列出风险且通过 `--force` 批准时继续。关机最多等待 90 秒确认状态为 `Stopped`。释放遇到实例状态类错误时退避重试，并在确认实例查不到后更新清单。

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

本地安装标识写在 `~/.p7deploy/owner.json`。应用已有不同归属时，`deploy` 默认中止，`--force` 可显式接管。主机操作要求本地清单的 `createdBy` 为 `true`。释放还核对 `/srv/.p7deploy/host.json` 的 `created_by` 为 `true`。新建主机通过 cloud-init 写入远端归属清单。SSH 无法连接时，`--force` 允许以本地归属继续执行。DNS 只删除登记了 `created: true` 且重新核对匹配的记录，复用的解析保留。远端镜像清理以发布清单为归属依据，并检查镜像是否仍被引用。

## 发布与恢复

部署检查应用归属、候选状态和现有服务，按需取得确认。镜像经 SSH 传到目标机或复用经核验的镜像。随后保存版本配置，登记候选版本并启动容器。有域名时配置 Caddy 站点，并按需管理 DNS。验收核对容器、镜像及访问结果。有域名时检查 HTTPS，无域名时检查主机内直连。

验收通过后写入版本的 `committed` 标记，以原子移动更新 `current` 指针，再移除候选标记。未完成的候选在 30 分钟内阻止新的发布操作，超过 30 分钟的有效候选标记可自动清除。确认对应发布已经停止后，也可用 `deploy --forget-candidate` 查看并批准删除候选标记。此操作仅清除标记。回滚从带 `committed` 标记的历史版本中选择目标。

`stop` 暂停应用，`start` 恢复运行。`down` 撤下站点并停止容器，保留恢复所需的清单与数据。`rm --purge` 删除应用数据、部署配置及符合归属条件的 DNS 记录。

## 凭据

用户本人在终端运行 `p7deploy auth`，将 AccessKey 和可选 STS Token 写入家目录的 `~/.p7deploy/credentials.json`，文件权限为 `0600`。工具只从该文件读取凭据。缺少凭据时，请由用户本人运行 `p7deploy auth`。

## 命令与参数

通用参数为 `--provider <aliyun>` 与 `--json`。各命令可用 `--help` 查看参数。

| 命令 | 参数 |
| --- | --- |
| `auth` | 终端录入 AccessKey |
| `scan` | `--region <id>` |
| `host new` | `--region <id>`、`--zone <id>`、`--name <name>`、`--spec small\|medium\|large`、`--approve-plan <token>`、`--yes` |
| `host ls` | 通用参数 |
| `host rm <name\|id>` | `--stopped`、`--released`、`--force`、`--approve-plan <token>`、`--yes` |
| `bootstrap` | `--host <ip>`、`--mirror <url 或 prefix:url>` |
| `deploy` | `--host <ip>`、`--image <ref>` 或 `--build`、`--dockerfile <path>`、`--context <dir>`、`--tag <tag>`、`--env <name>`、`--build-timeout <seconds>`、`--app <name>`、`--domain <fqdn>`、`--base-domain <zone>`、`--no-dns`、`--approve-plan <token>`、`--forget-candidate`、`--force` |
| `status`、`start` | `--host <ip>`、`--app <name>` |
| `rollback`、`stop`、`down`、`rm --purge` | `--host <ip>`、`--app <name>`、`--approve-plan <token>` |
| `prune --local` | `--apply`、`--approve-plan <token>` |
| `prune --host <ip>` | `--app <name>`、`--apply`、`--approve-plan <token>`、`--keep <n>` |

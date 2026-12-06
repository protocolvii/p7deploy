# p7deploy 设计方案

> 状态：已实现。命令集全部落地，并在真实阿里云环境完成端到端验证。

本文件描述一套「把本地已有或由项目构建的 Web 镜像发布到阿里云 ECS 并上线」的 CLI + skill。
面向不熟悉云部署的用户。

## 1. 范围与边界

**做**：从「项目或镜像已就绪」到「域名可访问」，以及上线后的启停/删除/清理。

支持调用项目已有构建流程，把可验证的 Web 产物制成 linux/amd64 镜像；项目负责构建配置、依赖、应用测试与 CI；目标机只运行发布产物。
本工具在部署侧的输入是两个值：

- `app`：应用名。**唯一性范围 = 单台主机内的 `/srv/` 目录名**，只允许 `[a-z0-9-]`，长度 2–40。
- `image`：本地镜像引用 `app:<env>-<sha>`，部署时解析成本地 image ID。

**运行位置**：CLI 在本地/CI 跑，目标机只承担 ssh 与 docker，不做构建。

## 2. 命令集

```
p7deploy auth                     保存阿里云凭据（交互输入，不落 shell history）
p7deploy scan                     只读侦察：域名 / 主机 / 网络 / 安全组 / keypair / 余额
p7deploy host new                 新建 ECS（先出 plan，--yes 才执行）
p7deploy host ls                  列出已知主机
p7deploy host rm <id>             删除主机（--stopped 保盘 / --released 释放，分开）
p7deploy bootstrap --host H       初始化目标机（网络、docker、caddy）
p7deploy deploy --host H --app A (--image I | --build)  本地准备镜像 + 发布
p7deploy status --host H          当前部署状态
p7deploy rollback --host H        回到上一个已提交的发布
p7deploy stop|start --host H      暂停 / 恢复运行
p7deploy down --host H            撤站点、停容器，保留可恢复清单与 data
p7deploy rm --host H --purge      移除部署并删除 data、站点、自建 DNS
p7deploy prune --local [--apply --approve-plan TOKEN]    清理本地镜像与构建缓存
p7deploy prune --host H [--apply --approve-plan TOKEN] 清理目标机上超出保留数的镜像
```

**输出约定**：stdout 只输出结构化结果（`--json` 给稳定 schema），进度和日志走 stderr。
退出码分四类：0 成功、2 需用户操作、3 可重试失败、4 需要人工恢复。
凭据、私钥、STS token 永不进入任何输出。

## 3. 交互决策树（scan 之后）

```
scan
 ├─ 已有主机 → 列出（id/规格/区域/公网IP/状态/是否本工具创建）
 │    └─ 用户选一台 → 接入检查 → 直接 deploy，不再问区域、网络、规格
 └─ 无主机 → 问区域（杭州 / 上海，默认杭州）
      → 网络：按固定名 p7-default 查，没有就建
      → 规格：①2C2G 纯静态 ②2C4G 常规 ③2C8G 稍大
      → 系统：Ubuntu 24.04，不问
      → 带宽：按量计费 + 档位 1M/2M/5M/自定义

域名
 ├─ 有（可能多个）→ 列表选择
 │    ├─ 子域自定义 → 查重，被占用则提示当前指向并让用户改
 │    └─ 子域随机 → 6 位，查重
 └─ 无 → 标为「访问入口待办」，给出应填的 A 记录并停在此状态
```

四问上限只约束**正常路径的偏好采集**。所有会花钱、停服或删除的动作必须先生成 plan，
绑定账户、资源、影响和预估费用，用户批准**这一份 plan** 后才执行。其余步骤自动执行。

## 4. 主机侧规范

### 4.1 目录

```
/srv/.p7deploy/host.json          主机档案
/srv/.p7deploy/lock               主机级互斥（写 Caddy、删主机时持有）
/srv/.p7deploy/pending-dns.json   待清理/待登记的 DNS 记录，独立于发布包
/srv/<app>/docker-compose.yml     当前生效的 compose
/srv/<app>/releases/<ts>/         发布包：compose、站点配置、image_id
/srv/<app>/releases/candidate     待验收的发布（未提交）
/srv/<app>/releases/current       已生效发布的指针
/srv/<app>/data/                  持久数据（挂载）
/srv/<app>/logs/                  应用日志
/etc/caddy/Caddyfile              仅含 import sites/*.caddy
/etc/caddy/sites/<app>.caddy
```

### 4.2 主机档案

```json
{
  "marker": "p7deploy",
  "host_uid": "稳定随机 ID，一次生成不再变",
  "created_by": true,
  "cloud": {"account_id": "...", "region": "...", "instance_id": "..."},
  "created_at": "...",
  "docker": {"version": "..."},
  "caddy": {"mode": "container", "container": "p7-caddy", "network": "p7net"},
  "projects": [{"app": "...", "dir": "/srv/...", "domain": "...", "deployed": true}]
}
```

**`created_by` 与 `cloud` 三元组只在 `host new` 成功时写入。**
仅凭 `host.json` 存在只能证明「被接管过」，**不能**证明「由本工具创建」——
后者才允许释放实例。接入已有主机时 `created_by: false`，`cloud` 留空或只记人工核对的实例 ID。

同一台机可被多个项目共用：各自的 `releases/` 与 `/srv/<app>/` 互不干扰。
`host_uid` 用于把主机档案和项目档案对上，IP 变化后不会认错机器。

### 4.3 项目档案（在项目仓库内）

`.p7deploy/state.json`：`{app, host_uid, host, dir, domain, current: {image_id, tag, ts}}`

**回滚依据是 `releases/current` 指向的发布包，不是 state 里的 tag。**

## 5. 网络与端口

- 先建一次自定义网络 `p7net`，固定名字，不复用 compose 自动生成的 `<project>_default`。
- 每个项目的 compose **顶层**声明 `networks: {p7net: {external: true}}`，
  并且**每个 service 也要写 `networks: [p7net]`**，只写顶层不会把服务接进去。
- 应用容器**只 `expose`，不 `ports`**，容器内固定监听 `0.0.0.0:8080`。
- Caddy 是**全局单例容器**，映射宿主 80/443，连 `p7net`，按服务名反代到 `app:8080`。
- 配置目录挂宿主 `/etc/caddy` 到容器 `/etc/caddy`；`validate` 和 `reload` 都**在容器内执行**。
  证书目录 `/data` 挂持久卷，否则重建会重签、撞 Let's Encrypt 限额。
- **宿主已有第三方反代（nginx/apache）时不支持接入**：应用只 `expose`，宿主上没有端口可转。
  判定该主机不适用，让用户换机或自行处理。

## 6. 镜像传输与引用

`docker save | ssh -i <key> host 'docker load'`。

- 首版用未压缩 tar 流；是否加压缩按本机实测决定。
- 传完比对两端**本地 image ID**（`docker inspect -f '{{.Id}}'`），并检查管道两端退出码（`set -o pipefail`）。
- `docker load` 幂等，断线重跑即可。
- 构建平台固定 `linux/amd64`（常量，非配置项）。

**引用方式：不用 `repo@sha256:manifest`。**

`docker save/load` 之后只有本地 image ID（config digest），**没有 registry 的 manifest digest**，
`RepoDigests` 对纯本地构建的镜像是空的。所以 `app@sha256:…` 这种写法解析不了。

改为：

- 每次发布分配**唯一本地 tag**：`app:rel-<UTC 时间戳>`，不复用旧 tag。
- compose 写 `image: app:rel-<ts>` + `pull_policy: never`，禁止 compose 去仓库找。
- 三处都要核对 **image ID**（load 后、up 前、验收时）。
- 发布包里记录 image_id，回滚按发布包的 compose 换 tag 重启。

**上传前校验镜像运行契约**，缺一条就停：

1. `Architecture` 是 `amd64`
2. 容器内应用监听 `0.0.0.0:8080`（不是 `127.0.0.1`）
3. 深路由能返回应用页面，不是万能 200

**磁盘预留按镜像归档大小 ×2 估算**（load 解压 + 保留旧版峰值），2GB 只是下限。

### 6.1 本地构建

`--build` 优先使用 `--dockerfile`，其次是项目根的 Dockerfile 和 build/Dockerfile。零配置仅支持带 build script 的静态项目，优先采用 Vite 的静态 outDir，否则从 dist 和 build 中识别唯一输出。根据锁文件安装依赖，运行项目构建，校验 HTML 和 JS/CSS，再用临时上下文打包。

默认镜像引用为 `<app>:<env>-<sha>`，环境默认为 prod，非 Git 项目使用时间戳。`--tag` 可覆盖，`--build-timeout` 以秒指定各构建阶段超时，默认 1200 秒。构建后用完整 image ID 在本机启动临时容器，探测首页、静态资源、SPA 回落和缺失资源。停服计划绑定完整 image ID，批准时通过 `--image` 继续使用已构建的镜像。

## 7. bootstrap（目标机初始化）

```
1. 检查（只读）：OS、磁盘、内存、时间同步状态、出网
2. 端口：ss -lntp 查 80/443；docker ps 查其他容器的端口映射
     → 被第三方占用：判定该主机不适用，停止
3. docker：有则校验版本；无则装（装之前进 plan，用户批准）
4. 建 p7net 网络并校验（幂等）
5. caddy：查 p7-caddy 容器与 /etc/caddy 挂载；无则创建
6. 就绪判定：caddy 容器 running、`caddy version` 可执行、网络里有 caddy
```

**网络必须在 caddy 之前**。每一步幂等，可重跑。每一级降级都打印实际走了哪条路径。

不做：预拉应用基础镜像（目标机不构建）、目标机上的 `builder prune`。

## 8. 部署与验收（两阶段提交）

```
A. 候选阶段
 1. 校验镜像契约
 2. 上传镜像，比对 image ID
 3. 写 releases/candidate/（compose、站点配置、image_id），
    同时把当前 current 的 compose 与站点配置复制进候选包作为「恢复信息」
 4. docker compose up -d --force-recreate
 5. 域名：写 pending 意图 → AddDomainRecord → 对账 → 登记 RecordId
 6. 写站点片段，容器内 caddy validate，通过后 reload

B. 门槛阶段（可停可续）
 7. 等解析：权威 DNS 与外部递归两条路径的 A/AAAA
 8. 备案门槛：HTTP 探测命中拦截页即进入 waiting_icp，不等证书
 9. 等证书：轮询实际 https 请求，证书有效且响应来自本次发布；
    轮询期间每轮都做一次拦截页检测，命中即转 waiting_icp，避免备案晚触发时卡死

C. 提交阶段
10. 验收：容器 running + image ID 匹配 + / 200 + 深路由返回应用内容
11. 全部通过才把 current 指针指向本次发布包，删除 candidate 标记

失败处理：current 保持指向上一版；`resume` 从记录的阶段继续；
`rollback` 用恢复信息把上一版 compose 与站点配置重新应用。
```

**发布不是零停机。** 单机单容器的形态下，第 4 步会用新容器替换旧容器，
失败时要靠回退重新拉起上一版，中间有几十秒不可用。这是本方案接受的代价，
不引入蓝绿双容器或流量切换；需要零停机的场景应另做设计。
（文档不再声称「失败时线上流量不受影响」——`current` 指针保护的是回滚依据，不是流量。）

**状态机**：`candidate` → `app_ready` → `waiting_dns` → `waiting_icp` → `waiting_cert` → `public_ok`

`caddy reload` 返回成功**不等于**证书已签发——reload 只应用配置，签发是异步的。
「上线」的判据是第 10 步四条全过，且 current 指针已提交，不是容器 Up。

**域名记录要能重跑**：调用前把意图（域名、RR、类型、目标 IP）持久化到 `pending-dns.json`；
重跑先 `DescribeDomainRecords` 对账，能确认归属就补登 `RecordId`，无法确认则停住等人工。

## 9. 生命周期

| 命令 | 效果 | 可逆 |
|---|---|---|
| `stop` | 停容器，保留 compose、站点、data | 是（`start` 恢复） |
| `start` | 从保留的 compose 与站点重新 up | — |
| `down` | 停容器、撤站点（reload）、标记未部署；**保留 compose、releases、data** | 是 |
| `rm --purge` | 删 compose、releases、data、站点、自建 DNS 记录 | 否 |
| `host rm --stopped` | 关机保盘（节省停机模式恢复后公网 IP 可能变，要重新核对 DNS） | 是 |
| `host rm --released` | 释放实例 | 否 |

`purge` 清理顺序：**先把待删的 DNS 记录（RecordId + 预期内容）落进
`pending-dns.json`**，再依次删站点片段 → reload → 容器 → compose/releases → data → DNS。
DNS 删除成功或确认不存在后才清掉 pending 记录；任何一步失败都留可重试记录，
不会因为发布包先被删掉而失去 DNS 的删除依据。

`host rm` 前置检查（在主机锁内执行）：
- `created_by` 不为 true → **拒绝**，让用户去控制台操作。
- `created_by` 为 true 但 `cloud` 三元组与云端实查不符 → 拒绝，要求人工确认。
- `projects` 非空 → 列出并拒绝，要求先逐个 `down`/`rm`。
- 有中断中的操作记录 → 拒绝，先恢复。
- 释放前打印具体资源清单；按量实例创建时开 `DeletionProtection`，释放前显式关闭。

## 10. 保留与清理

保留数统一为「当前 + 前 2 个」，**本地和远端分开执行，认领方式不同**：

- **本地镜像**：build 时打 label `p7deploy.app=<app>`，清理优先按 label 认领，也匹配 `<app>:rel-*` 和 `<app>:<env>-<8位十六进制>`。清理超出保留窗口、未被容器引用且未被本地发布记录保护的镜像。
  被容器引用的删不掉，跳过并提示。
- **本地构建缓存**：单独一项，`docker buildx prune`。缓存经常比镜像还大。
- **本地 save 的 tar**：传完立即删。
- **远端镜像**：按 `/srv/<app>/releases/` 认领，只删本项目且不在保留窗口内的。
- **日志**：compose 用 `json-file`，`max-size: "10m"`、`max-file: "3"`（值必须是字符串）；
  Caddy 用文件日志并配 `roll_size`/`roll_keep`。
- 容器不设 TZ，默认 UTC。

实测参考：一台普通开发机 8 个镜像 3.29GB，其中 3.21GB 可回收；build cache 334MB 全可清。

## 11. 凭据

- 存放：`~/.p7deploy/credentials.json`，`chmod 600`，**不在项目目录内**。
- 读取顺序：`ALIBABA_CLOUD_ACCESS_KEY_ID` / `_SECRET` / `_SECURITY_TOKEN` → 上述文件。
  STS 场景下 secret 与 token 必须同时提供。
- `p7deploy auth` 只交互输入，不提供 `--secret` 参数（否则进 shell history 与进程列表）。
- 该命令由用户本人在自己的终端执行。
- 用户若在对话中直接发送 AK：不回显、不写日志，提示**立即去阿里云撤销并重建**；
  若确需落盘，明确告知这是临时措施。
- 执行前先确认账户与权限，把「缺权 / 凭据过期 / 未开通 / 余额不足 / 无资源」分开报告。

## 12. 已知限制

- 境内 ECS + 域名走 80/443 需 ICP 备案；未备案时域名不可访问，用户自行处理。
  新办备案可能要求包年包月实例，按量实例未必符合资格——购买前先确认。
- 回滚只保证镜像与站点配置，不保证 `/srv/<app>/data` 的结构兼容。
- 发布不是零停机，失败回退有几十秒不可用窗口（见 §8）。
- 带宽按量计费时上限不额外收费，只按流量；包月固定带宽才需要考虑 1M 省成本。
  实例付费方式和公网流量计费是两件事，plan 里要分列。
- 同一台机只支持同一信任边界内的多项目共用；需要隔离时分机。

## 13. 待定

- 多环境（staging/prod）落在同一台主机还是分开：目前按「同主机、不同 app 目录」设计。

## 修订记录

### v0.3.1 相对 v0.3

1. 证书轮询期间持续检测备案拦截页，备案晚触发时不会卡在 waiting_cert。
2. 明确「发布不是零停机」，不再声称失败时流量不受影响；单机单容器形态接受几十秒停机窗口。
3. `purge` 前先把 DNS 的 RecordId 与预期内容落入独立的 `pending-dns.json`，
   避免先删发布包导致 DNS 失去删除依据。

### v0.3 相对 v0.2

1. 镜像引用改为「唯一发布 tag + `pull_policy: never` + image ID 核对」。
   `docker save/load` 后没有 registry manifest digest，`app@sha256:` 解析不了。
2. 主机档案增加 `created_by` 与 `cloud{account_id, region, instance_id}`；
   释放实例的判据从「有 host.json」改为「created_by=true 且云端实查一致」。
3. 域名记录增加 pending 意图 + 对账，解决断线后 RecordId 丢失或重复创建。
4. 状态机把备案拆成独立门槛，拦截页不再被误判成「证书没签」而卡死。
5. 发布改为两阶段提交：先写候选包（含恢复信息）再替换，验收通过才移动 current 指针。

### v0.2 相对 v0.1

1. bootstrap 顺序改为「建网络 → 起 caddy」。
2. 删除「让第三方反代转 127.0.0.1:8080」——应用只 expose，宿主无此端口。
3. 重定义 stop/start/down/purge 语义，down 不再删 compose。
4. 回滚依据从 tag 改为发布包。
5. 补 AddDomainRecord 步骤与 RecordId 登记。
6. 验收增加「reload 成功 ≠ 证书签发」。
7. 增加镜像运行契约校验、管道两端退出码、磁盘 ×2 估算。
8. 增加本地清理机制（label 认领 + build cache + save tar）。
9. compose 的 service 级 networks、日志选项字符串类型、Caddy 容器内 validate/reload。
10. 删除「预拉基础镜像」与目标机 builder prune；输出约定加 stdout/stderr 分离与退出码分类。

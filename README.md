# p7deploy

p7deploy 是一套阿里云发布工具，帮你把 Web 项目放到 ECS（阿里云的云服务器）上，配置访问网址和 HTTPS（加密访问）。你需要一个阿里云账号、一个能构建出可发布版本的项目，以及装在自己电脑上的 Docker（打包和运行应用的工具）。

## 安装

在要发布的项目目录打开终端，也就是用来输入命令的窗口。先运行 `node --version`，确认 Node.js（运行安装工具和 p7deploy 所需的环境）版本。输出形如 `v22.20.0`。两步都要做的话，请用 Node.js 22.20 或更新版本。

### 1. 装技能

技能（Agent Skill）是一份给编程助手读的操作说明，让它知道什么时候调用 p7deploy，以及哪些决定要交给你。在项目目录运行下面的命令，按提示选你使用的客户端。 `npx` 是随 Node.js 提供、用来启动安装工具的命令。

```bash
npx skills add https://github.com/protocolvii/p7deploy --skill p7deploy
npx skills list
```

列表里应出现 `p7deploy`。项目级安装常见位置是 `.agents/skills/p7deploy/SKILL.md`，具体以安装输出为准。回到客户端，在该项目里确认它能看到 `p7deploy` 技能，必要时重开项目会话。 [技能安装工具](https://github.com/vercel-labs/skills)

### 2. 装 CLI

CLI 是在终端里运行的命令行工具，技能靠它做实际发布。CLI 单独使用支持 Node.js 20 或更新版本。用 Node.js 附带的安装工具 `npm` 把命令装到本机，然后查看帮助。

```bash
npm install -g github:protocolvii/p7deploy
p7deploy --help
```

成功时第一行是 `p7deploy — 把已构建的镜像发布到云主机并上线`，接着会列出 `auth`、`scan`、`deploy` 等命令。镜像是把应用和它运行所需的文件打在一起的包。

## 准备阿里云凭据

准备一个 RAM 用户的 AccessKey。RAM 用户是主账号下单独分配权限的身份，AccessKey（简称 AK）是一对供程序访问阿里云的密钥。这个用户需要能查询和管理 ECS（云服务器）、VPC（云上的专用网络）和 DNS（把域名指向服务器的服务）。 [阿里云 AccessKey 控制台向导](docs/aliyun-access-key.md)

## 第一次运行

**在你自己的终端里运行 `p7deploy auth`。** 根据提示分别粘贴 AccessKey ID 和 AccessKey Secret，每项按一次回车。最后问到 STS Token（临时凭据才会用到的安全令牌）时，用向导创建的长期密钥直接回车。

输入像密码一样隐藏，屏幕上看不到字符。你在自己的终端录入，编程助手拿不到这些输入，也不应该收到你的 AK。请勿把密钥贴到聊天窗口。

看到 `凭据已保存并验证通过：` 和文件路径，就完成了保存及 ECS 的基础验证。接着运行 `p7deploy scan`，查看账号里的主机、网络和域名，并检查输出里是否有权限错误。没有凭据时，编程助手应停下来，等你本人完成录入。

## 让编程助手帮你上线

在项目里发下面这段话，也可以直接把仓库地址和这段话一起发给助手。

> 请读 https://github.com/protocolvii/p7deploy 的 README 和技能说明，帮我安装 p7deploy 技能和命令行工具，再把当前项目发布到阿里云。先检查 Node.js 版本、p7deploy 帮助和本机 Docker 是否可用。缺 Docker 时先告诉我怎么装，等我同意再安装。缺阿里云凭据时请等我在自己的终端运行 p7deploy auth。开新服务器、停服或删除前，请先把计划给我确认。

助手会先检查项目和电脑上的工具。环境就绪且你录入凭据后，它可以用 `p7deploy scan` 只查看资源，再和你确定三件事。

1. **镜像来源**。用电脑上已经打好的镜像包，还是用当前项目的构建命令现场打包。你可以让助手先看项目再判断。
2. **主机**。用你已有的 ECS，还是新开一台。如果有现成主机，告诉助手它的公网 IP，也就是这台机器在互联网上的数字地址。
3. **域名**。用你指定的网址（例如 `shop.example.com`）、由工具在已有主域下选一个新网址，还是先只在服务器上检查应用。

从零开始时，助手用一条 `p7deploy host new --bootstrap` 命令生成创建和初始化的合并计划。你只需确认一次，助手就能开机、装 Docker、开放 80/443 并启动反向代理。初始化只可能产生下载流量费用。拿到公网 IP 后，你也可以运行 `p7deploy status --host <ip>` 查看准备进度。

发布完成后，打开助手给你的 HTTPS 地址，确认首页和一个应用内页面（例如登录页）能正常显示。

## 常见问题

**没装 Docker 怎么办？** macOS 安装并打开 Docker Desktop，已有 Homebrew（软件安装工具）可运行 `brew install --cask docker-desktop`。Windows 安装并打开 Docker Desktop，可在 PowerShell（Windows 的命令窗口）运行 `winget install --exact --id Docker.DockerDesktop`，按提示启用 WSL 2（Windows 的 Linux 运行环境），并在 WSL 里的项目终端工作。Linux 用发行版的软件包管理工具安装 Docker Engine（Docker 的后台服务），例如 Ubuntu 上先运行 `sudo apt update`，再运行 `sudo apt install docker.io` 和 `sudo systemctl enable --now docker`。在运行 p7deploy 的同一个终端执行 `docker info`，应看到 `Server` 信息且没有连接或权限错误。如果 Linux 提示权限不足，请让本机管理员给当前账号配置 Docker 访问权限。本机 Docker 用于构建、检查和传输镜像。服务器上的 Docker 由 p7deploy 在初始化主机时按需安装。

**「监听 `0.0.0.0:8080`」是什么，要改代码吗？** 监听就是等候访问请求。端口 `8080` 是应用接收请求的编号，`0.0.0.0` 让应用在容器内接收其他程序发来的请求。容器是镜像启动后运行应用的隔离环境。配置域名时，p7deploy 会设置反向代理（先接收访客请求、再转交给应用的程序），把请求交给应用的 `8080` 端口，并通过 HTTPS 证书让浏览器确认站点身份。用普通前端脚手架（生成项目骨架的工具）做出的静态站点，能被 p7deploy 识别时无需修改开发服务器，工具自带的网页服务会监听正确的地址。自己写的服务若把端口固定成 `3000` 或只监听 `127.0.0.1`（只有服务自身所在环境能访问），就改应用的启动配置。例如 Node.js 可用 `server.listen(8080, '0.0.0.0')`，Go 可用 `http.ListenAndServe("0.0.0.0:8080", handler)`。改完重新构建镜像。

**我的项目不是 Node.js 或前端项目，能发布吗？** 可以。任何语言的 Web 项目，只要能打成符合要求的 `linux/amd64` 镜像（用于常见 Intel 或 AMD 处理器的 64 位 Linux 镜像），就可以发布。静态站点是直接把构建好的网页文件交给浏览器的站点，符合自动识别条件时可以零配置发布。项目需要已有构建脚本，输出目录须包含有效的 `index.html` 和 JavaScript 或 CSS 文件，且通过本地访问检查。由服务端生成页面或处理请求的项目可以提供自己的镜像，或提供 Dockerfile（告诉 Docker 如何打包的文件）。

**没有域名行不行？** 没有给应用单独准备网址也可以。账号里已有可用的主域（例如 `example.com`）时，p7deploy 可以自动生成一个子域名（例如 `a1b2c3.app.example.com`）。如果账号里连主域也没有，要给访客提供 HTTPS 网址，请先准备一个可在该账号管理解析的主域。只想先验收应用时，可以让助手用 `--no-dns` 且省略 `--domain`，工具会在服务器内部检查访问。

**会不会乱花钱？** 新开服务器会新增云资源费用。p7deploy 会先给你看账号、资源、影响和预估费用，等你明确确认后才创建。复用现有主机无需再买一台，原有的服务器、磁盘和网络流量仍按阿里云规则计费。

**代码和密钥会传到哪？** 项目在你电脑上构建，发布时通过 SSH（加密的远程连接）把打包好的镜像传到你自己账号下的 ECS。p7deploy 只把 AK 保存在本机的 `~/.p7deploy/credentials.json`，用它在本机发起签名的阿里云请求。镜像会带上构建时打包进去的文件，请把项目密钥留在镜像之外。

---

## 高级用法

### 命令总览

完整参数用 `p7deploy <命令> --help` 查看。带子命令或模式的命令也可查对应帮助，例如 `p7deploy host new --help` 和 `p7deploy prune --host 203.0.113.10 --help`。示例里的 IP、主机名和应用名请替换为实际值。

| 命令 | 作用 | 最小示例 |
| --- | --- | --- |
| `auth` | 由用户本人在终端录入阿里云凭据 | `p7deploy auth` |
| `scan` | 只读查询云上的主机、域名和网络资源 | `p7deploy scan` |
| `host new` | 生成创建主机的计划，可加 `--bootstrap`，一次确认后创建并初始化 | `p7deploy host new --bootstrap` |
| `host ls` | 查看本地已登记的主机 | `p7deploy host ls` |
| `host rm` | 为工具创建并登记的主机生成停机计划，释放实例用 `--released` | `p7deploy host rm p7-web` |
| `bootstrap` | 检查主机，需要变更时确认一次计划，再准备 Docker、网络和 Caddy（反向代理） | `p7deploy bootstrap --host 203.0.113.10` |
| `deploy` | 构建或复用本地镜像，上传并验收 | `p7deploy deploy --host 203.0.113.10 --app shop --build` |
| `status` | 查看主机就绪情况和应用列表，带 `--app` 时查看指定应用 | `p7deploy status --host 203.0.113.10` 或 `p7deploy status --host 203.0.113.10 --app shop` |
| `rollback` | 回到上一个已通过验收并记录的版本 | `p7deploy rollback --host 203.0.113.10 --app shop` |
| `stop` | 暂停应用 | `p7deploy stop --host 203.0.113.10 --app shop` |
| `start` | 恢复应用运行 | `p7deploy start --host 203.0.113.10 --app shop` |
| `down` | 撤下站点并停止容器，保留发布记录和数据 | `p7deploy down --host 203.0.113.10 --app shop` |
| `rm --purge` | 删除应用发布记录和数据 | `p7deploy rm --purge --host 203.0.113.10 --app shop` |
| `prune --local` | 查看可清理的本地镜像和构建缓存 | `p7deploy prune --local` |
| `prune --host` | 查看指定应用可清理的远端镜像 | `p7deploy prune --host 203.0.113.10 --app shop` |

发布已有镜像时，把 `--build` 换成 `--image shop:prod-a1b2c3`。冒号后的部分是 tag，也就是用来指定镜像版本的标签。遇到涉及费用、停服或删除的计划，先核对计划，再用命令提示的 `--approve-plan <token>`（对应此次计划的确认字符串）执行。批准由 `--build` 生成的发布计划时，按提示用计划里的 `--image` 替换 `--build`，沿用已经构建的镜像。执行镜像清理时用 `--apply` 生成执行计划。

### 应用管理

- **多应用与归属**。一台主机可以跑多个应用，Caddy 按域名把请求转给对应应用。每个应用有自己的数据目录，同一台主机上的 `--app` 名称须唯一。首次部署会登记本地安装的归属标识。看到「已由另一个部署端占用」时，先核实是哪个应用，明确要接管后才加 `--force`。
- **换域名**。沿用同一个 `--host`、`--app` 和要保留的镜像，带 `--domain <新域名>` 重新部署。新域名的主域必须能在账号中管理。工具会尝试撤销自己创建且仍匹配的旧解析，用户自己建的解析会保留。
- **回滚**。用 `status` 核对当前发布，再用 `rollback` 回到上一个已记录的成功发布。回滚恢复发布版本，应用数据目录继续使用现有内容。有域名时，更新当前版本指针后还会验收公网 HTTPS。
- **下线与删除**。`down` 撤站并停止容器，会尝试移除工具自己创建的解析，保留数据和恢复所需的清单。`rm --purge` 一并删除数据、发布配置和符合归属条件的解析，应在确认无需保留数据后执行。

### 主机接入与规格

已有 ECS 使用 `bootstrap` 接入，准备一台可通过 SSH 登录的 Ubuntu 24.04 x86_64 主机，根分区可用空间须大于 4 GiB。默认用 `root` 和 `~/.ssh/p7deploy_ed25519` 登录，也可用 `--user`、`--key` 指定登录账号和本地私钥路径。已有 nginx 或 Apache 等第三方反向代理的主机不支持接入。已有主机可用 `scan` 在云端查找，`host ls` 用于查看本地登记。

新建主机默认用上海区域（`cn-shanghai`）和 Ubuntu 24.04。主机名默认由工具生成（`p7-` 加 6 位随机字符），不要用项目名——一台主机可以跑多个应用，名字要能长期使用。规格档位为 `small`（默认，2 核 2 GiB）、`medium`（2 核 4 GiB）、`large`（2 核 8 GiB），具体可用实例和预估费用以计划为准。服务器和系统盘按量计费，公网按流量计费。

每台电脑首次开主机时会自动生成自己的 SSH 密钥，云端按公钥指纹复用已有密钥对或自动导入。命名冲突时加公钥指纹后缀，控制台里已经不用的 `p7-deploy-*` 密钥对可以删除。

### 镜像契约

- 固定使用 `linux/amd64`，应用在容器内监听 `0.0.0.0:8080`。
- 容器可随时重建。应用保持无状态，也就是容器重建后仍能正常工作。需要跨重启保留的数据写入 `/app/data`，它对应主机上的 `/srv/<app>/data`。
- 用 `--build` 构建时，p7deploy 会在本机启动临时容器，检查首页及其引用的本地 JS 或 CSS。没有 Dockerfile 时，工具会尝试识别静态产物目录（`dist`、`build` 或可识别的 Vite `build.outDir`）并生成网页服务。

### 已知限制

- 复用已有 `p7-caddy` 容器时只提示镜像来源未经校验。需要校验时，先删除该容器，再运行 `bootstrap` 重建。
- SSH 首次连接使用 TOFU，自动记录目标机指纹，之后指纹变化会拒绝连接。换机或复用公网 IP 时，执行 `ssh-keygen -R <ip>` 清除旧记录。
- 公网验收要求从本机查询 DNS 能解析到目标机真实 IP。使用 fake-ip 代理时，工具优先用 DoH 查询，HTTPS 按目标 IP 直连。

### 退出码

退出码是命令结束时给调用方的数字结果。

| 退出码 | 含义 |
| --- | --- |
| `0` | 成功 |
| `2` | 需要用户操作或决定 |
| `3` | 可重试的失败 |
| `4` | 需要人工恢复 |

拿到 `2` 别原样重试。先读命令提示，完成所需的用户操作、选择或计划确认。

### 云厂商支持

当前只有 `aliyun`，未来可通过扩展云厂商实现接入其他平台。

### 仓库结构

- CLI 入口 [`bin/p7deploy`](bin/p7deploy)
- CLI 实现 [`src/`](src/)
- 技能定义 [`skills/p7deploy/SKILL.md`](skills/p7deploy/SKILL.md)

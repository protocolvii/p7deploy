# 阿里云适配

`--provider aliyun` 的实现依据。只列与本工具相关的调用和已知坑，完整文档以阿里云官方为准。

## 凭据

- 用户本人在终端运行 `p7deploy auth`，将 AccessKey 和可选 STS Token 写入家目录的 `~/.p7deploy/credentials.json`。工具只从该文件读取凭据。
- 走 Node SDK：`@alicloud/ecs20140526`、`@alicloud/vpc20160428`、`@alicloud/alidns20150109`、`@alicloud/openapi-client`。
- 按所用命令授予下表中的 ECS、VPC、AliDNS 和 STS 接口权限。

## 接口与命令

| 产品 | 接口 | 命令 | 用途 |
|---|---|---|---|
| STS | `GetCallerIdentity` | `host new`、`host rm` | 核对计划所属账号 |
| AliDNS | `DescribeDomains` | `scan`、`deploy` | 列出域名，查找部署域名所属的解析区 |
| AliDNS | `DescribeDomainRecords` | `deploy`、`down` | 检查解析冲突、查找可复用记录、删除前核对记录 |
| AliDNS | `AddDomainRecord` | `deploy` | 先登记创建意图，再添加解析并保存记录 ID |
| AliDNS | `DeleteDomainRecord` | `deploy`、`down` | 核对归属和记录内容后按登记的记录 ID 删除 |
| ECS | `DescribeInstances` | `scan`、`host new`、`host rm` | 查询实例、按名称查重或对账、按 ID 核对实例状态和公网 IP |
| ECS | `DescribeZones` | `host new` | 未指定可用区时枚举可用区 |
| ECS | `DescribeAvailableResource` | `host new` | 查询可用区内按量付费 VPC 实例规格的库存 |
| ECS | `DescribeInstanceTypes` | `host new` | 查询规格的 CPU、内存、架构和规格族 |
| ECS | `DescribeImages` | `host new` | 查找当前地域可用的 Ubuntu 24.04 x86_64 公共镜像 |
| ECS | `DescribePrice` | `host new` | 估算新实例每小时的费用 |
| ECS | `DescribeSecurityGroups` | `scan`、`host new` | 列出安全组或查找部署用安全组 |
| ECS | `DescribeSecurityGroupAttribute` | `scan`、`host new` | 查询安全组规则，找出尚未开放的端口 |
| ECS | `CreateSecurityGroup` | `host new` | 按需创建安全组 |
| ECS | `AuthorizeSecurityGroup` | `host new` | 按需放行公网 TCP 22、80、443 |
| ECS | `DescribeKeyPairs` | `scan`、`host new` | 列出密钥对或查询部署用密钥对的指纹 |
| ECS | `ImportKeyPair` | `host new` | 导入公钥，私钥保留在本地 |
| ECS | `RunInstances` | `host new` | 使用密钥对创建按量付费实例 |
| ECS | `ModifyInstanceAttribute` | `host rm --released` | 释放前关闭删除保护 |
| ECS | `StopInstance` | `host rm` | 普通停机，保留磁盘并继续计费 |
| ECS | `DeleteInstance` | `host rm --released` | 释放已停止的实例 |
| VPC | `DescribeVpcs` | `scan`、`host new` | 列出 VPC、查找可复用 VPC、等待就绪 |
| VPC | `DescribeVSwitches` | `scan`、`host new` | 列出交换机、查找可复用交换机、等待就绪 |
| VPC | `CreateVpc` | `host new` | 按需创建 VPC |
| VPC | `CreateVSwitch` | `host new` | 按需在所选可用区创建交换机 |

## 已知坑

1. **镜像 ID 随地域变化。** `host new` 先按 `acs:ubuntu_24_04_x64` 和 `ubuntu_24_04_x64` 查询镜像族，再按镜像名称前缀查找。
2. **规格库存随可用区变化。** 用 `DescribeAvailableResource` 查可售库存，再用 `DescribeInstanceTypes` 核对规格属性。
3. **创建超时后实例可能已经存在。** `host new` 先按名称查询实例，需要重试时沿用同一个 `ClientToken`。
4. **新实例启用删除保护。** `host rm --released` 在释放前关闭删除保护。普通停机使用 `KeepCharging`，保留磁盘并继续计费。
5. **域名部署需要 HTTPS 可达。** 工具不查询 ICP 备案状态，部署时通过实际 HTTPS 请求验收。

## 规模档位

| 档位 | 用途 | 目标规格 |
|---|---|---|
| `small` | 纯静态前端 | 2 核 2 GiB |
| `medium` | 常规（含轻后端） | 2 核 4 GiB |
| `large` | 数据量稍大或并发较高 | 2 核 8 GiB |

默认 `small`，实际规格以计划为准。依次在 u2a、c9a、c8a、c7a、c6a 中匹配目标核数和内存，未匹配时从有库存的非突发型 x86 规格中选择 CPU 和内存最接近的规格。
地域默认 `cn-shanghai`。用 `--zone` 指定可用区时，在该区查询库存。新建实例且未指定可用区时，`host new` 按规格接近程度和规格族优先级比较各区库存，找到完全匹配的 u2a 规格即可结束查询。

## 计费与带宽

新实例和系统盘按量付费，实例使用 `InstanceChargeType=PostPaid`。系统盘为 40 GiB 的 `cloud_essd`。

公网使用 `InternetChargeType=PayByTraffic`，出带宽峰值为 100 Mbps，公网出流量按实际用量计费。

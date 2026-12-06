# 阿里云适配

`--provider aliyun` 的实现依据。只列与本工具相关的调用和已知坑，完整文档以阿里云官方为准。

## 凭据

- `ALIBABA_CLOUD_ACCESS_KEY_ID` / `ALIBABA_CLOUD_ACCESS_KEY_SECRET`，STS 场景再加 `ALIBABA_CLOUD_SECURITY_TOKEN`。
- 走 Node SDK：`@alicloud/ecs20140526`、`@alicloud/vpc20160428`、`@alicloud/alidns20150109`、`@alicloud/openapi-client`。
- 最小权限按三个产品分别授权：ECS、VPC、DNS（AliDNS）。个人账号通常直接用主账号 AK，这属于已知取舍。

## scan 用到的只读接口

| 目的 | 接口 |
|---|---|
| 域名列表 | `alidns DescribeDomains` |
| 已有解析 | `alidns DescribeDomainRecords` |
| 实例列表 | `ecs DescribeInstances` |
| 实例状态 | `ecs DescribeInstanceStatus` |
| 网络 | `vpc DescribeVpcs` / `DescribeVSwitches` |
| 安全组 | `ecs DescribeSecurityGroups` |
| 密钥对 | `ecs DescribeKeyPairs` |
| 可用镜像 | `ecs DescribeImages` |
| 可用规格与库存 | `ecs DescribeInstanceTypes`（按可用区过滤） |

## host new 用到的写接口

| 目的 | 接口 | 备注 |
|---|---|---|
| 导入公钥 | `ecs ImportKeyPair` | 只传 `PublicKeyBody`，私钥永远留在本地；返回 `KeyPairFingerPrint` 用来比对 |
| 建实例 | `ecs RunInstances` | 传 `KeyPairName`，不要传密码 |
| 查公网 IP | `ecs DescribeInstances` | `PublicIpAddress.IpAddress[]` |
| 加 DNS | `alidns AddDomainRecord` | 保存 `RecordId`；调用前先落 pending 意图 |
| 删 DNS | `alidns DeleteDomainRecord` | 只按登记的 `RecordId` 删 |

`RunInstances` 必填：`RegionId`、`ImageId`、`InstanceType`、`SecurityGroupId`、`VSwitchId`、
`InstanceChargeType`、`SystemDisk.Category`、`SystemDisk.Size`。
可选但关键：`KeyPairName`、`InternetMaxBandwidthOut`、`InstanceName`、`ClientToken`。

## 已知坑

1. **`InternetMaxBandwidthOut` 必须 > 0 才会分配公网 IP**。等于 0 时机器起来也连不上。
2. **`AttachKeyPair` 对运行中的实例绑定后要重启才生效**。所以已有主机不走这条，改用 `ssh-copy-id` 追加公钥。
3. **镜像 ID 按地域不同**。用 `DescribeImages` 的 `ImageFamily` 精确查（Ubuntu 24.04 为 `acs:ubuntu_24_04_x64`），查不到再按名称前缀兜底；不要写死镜像 ID。
4. **实例规格按可用区有库存差异**。选规格前查 `DescribeInstanceTypes`，否则报 `InvalidInstanceType.NotSupported`。
5. **节省停机模式的实例恢复后公网 IP 可能变化**，DNS 要重新核对。普通停机保盘但继续计费。
6. **境内地域 80/443 需 ICP 备案**。本工具不检查备案状态；未备案的域名由用户自行处理，验收只会如实报告 HTTPS 不通。
7. **按量计费下带宽上限不额外收费**，只按实际流量；只有当实例是包年包月固定带宽时才需要压低上限。
8. **`ClientToken`** 用于创建幂等：超时后先 `DescribeInstances` 对账，再决定是否重试，避免开出两台。
9. **`DeletionProtection`**：按量实例建议创建时开启，`DeleteInstance` 前显式关闭。

## 规模档位

| 档位 | 用途 | 参考规格 |
|---|---|---|
| `small` | 纯静态前端 | 2C2G，`ecs.u2a-c1m1.large` |
| `medium` | 常规（含轻后端） | 2C4G，`ecs.c9a.large` |
| `large` | 数据量稍大或并发较高 | 2C8G，`ecs.u2a-c1m4.large` |

优先 AMD 计算型（c9a → c8a → c7a → c6a），缺货再按 CPU/内存兜底。
不做 1C1G：docker + 应用在 1G 上会 OOM。
可用区有库存差异，`host new` 会遍历可用区挑有货的。

## 计费与带宽

实例统一按量付费：`InstanceChargeType=PostPaid` + `InternetChargeType=PayByTraffic`。

公网带宽取峰值 `InternetMaxBandwidthOut=100`，不设固定带宽。
按流量计费下这个上限不影响费用，只影响下载速度；用户要包年包月，去控制台自己改。

`InternetMaxBandwidthOut` 必须大于 0，否则机器起来也没有公网 IP。

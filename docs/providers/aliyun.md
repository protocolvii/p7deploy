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
| 余额 | `bssopenapi QueryAccountBalance` |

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
3. **镜像 ID 按地域不同**。用 `DescribeImages` 按名称前缀匹配（Ubuntu 24.04 形如 `ubuntu_24_04_x64_*`），不要写死 ID。
4. **实例规格按可用区有库存差异**。选规格前查 `DescribeInstanceTypes`，否则报 `InvalidInstanceType.NotSupported`。
5. **节省停机模式的实例恢复后公网 IP 可能变化**，DNS 要重新核对。普通停机保盘但继续计费。
6. **境内地域 80/443 需 ICP 备案**，未备案时访问被拦截；拦截页会让 https 探测失败，要单独判别，不要当成证书问题。
7. **按量计费下带宽上限不额外收费**，只按实际流量；只有当实例是包年包月固定带宽时才需要压低上限。
8. **`ClientToken`** 用于创建幂等：超时后先 `DescribeInstances` 对账，再决定是否重试，避免开出两台。
9. **`DeletionProtection`**：按量实例建议创建时开启，`DeleteInstance` 前显式关闭。

## 规模档位

| 档位 | 用途 | 说明 |
|---|---|---|
| 2C2G | 纯静态前端 | 下限，低于此 docker + node 容易 OOM |
| 2C4G | 常规（含轻后端） | 默认推荐 |
| 2C8G | 数据量稍大或并发较高 | |

不做 1C1G：docker + 应用在 1G 上会 OOM。

## 带宽档位

`1M / 2M / 5M / 自定义`，默认「按量 + 5M」。按量时上限高不增加固定成本，只影响部署速度。

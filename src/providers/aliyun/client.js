import ecsPkg from '@alicloud/ecs20140526';
import vpcPkg from '@alicloud/vpc20160428';
import dnsPkg from '@alicloud/alidns20150109';
import openapiPkg from '@alicloud/openapi-client';

const EcsClient = ecsPkg.default;
const VpcClient = vpcPkg.default;
const DnsClient = dnsPkg.default;
const { Config } = openapiPkg;

function baseConfig(credentials, endpoint, region) {
  return new Config({
    accessKeyId: credentials.accessKeyId,
    accessKeySecret: credentials.accessKeySecret,
    securityToken: credentials.securityToken,
    endpoint,
    regionId: region,
    connectTimeout: 10000,
    readTimeout: 20000
  });
}

export function createClients(credentials, region) {
  return {
    region,
    ecs: new EcsClient(baseConfig(credentials, `ecs.${region}.aliyuncs.com`, region)),
    vpc: new VpcClient(baseConfig(credentials, `vpc.${region}.aliyuncs.com`, region)),
    dns: new DnsClient(baseConfig(credentials, 'alidns.aliyuncs.com', region))
  };
}

export { ecsPkg, vpcPkg, dnsPkg };

export function buildRequest(pkg, name, params) {
  const Ctor = pkg[`${name}Request`];
  if (!Ctor) throw new Error(`阿里云 SDK 里没有 ${name}Request`);
  return new Ctor(params);
}

export function describeError(error) {
  const code = error?.code || error?.name || 'UnknownError';
  const message = error?.message || String(error);
  const hints = {
    'InvalidAccessKeyId.NotFound': 'AK ID 不存在，检查是否复制完整。',
    SignatureDoesNotMatch: 'AK Secret 不对，重新运行 p7deploy auth。',
    InvalidAccessKeyId: 'AK ID 无效。',
    Forbidden: '这个 AK 缺少对应产品的权限，去 RAM 授权或换用有权限的账号。',
    'Forbidden.RAM': 'RAM 子账号缺少权限。',
    Throttling: '调用过于频繁，稍后重试。',
    InsufficientBalance: '账号余额不足，充值后再创建资源。',
    NoPermission: '没有权限执行该操作。'
  };
  return { code, message, hint: hints[code] || null };
}

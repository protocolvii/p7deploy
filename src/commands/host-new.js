import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { access, chmod, link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import openapi from '@alicloud/openapi-client';
import { approveHostPlan, hostPlanToken } from '../host-plan.js';
import { bootstrapResources, run as bootstrap } from './bootstrap.js';
import { runScript } from '../ssh.js';
import { updateHosts } from '../hosts.js';
import { loadCredentials, requireCredentials } from '../credentials.js';
import { buildRequest, createClients, describeError, ecsPkg, vpcPkg } from '../providers/aliyun/client.js';

const sshKeygen = promisify(execFile);
const KEY_FILE = join(os.homedir(), '.ssh', 'p7deploy_ed25519');
const KEY_NAME = 'p7-deploy';
const NETWORK_NAME = 'p7-default';
const IMAGE_PREFIX = 'ubuntu_24_04_x64';
const PORTS = [22, 80, 443];
const DISK = { category: 'cloud_essd', size: 40 };
const BILLING = { instanceChargeType: 'PostPaid', internetChargeType: 'PayByTraffic' };
// 按流量计费时，带宽峰值本身不额外收费，直接给到上限，不做限制。
const MAX_BANDWIDTH = 100;
const PREFERRED_FAMILIES = ['ecs.u2a', 'ecs.c9a', 'ecs.c8a', 'ecs.c7a', 'ecs.c6a'];
const SPEC_MEMORY = new Map([['small', 2], ['medium', 4], ['large', 8]]);
const AMD_ORDER = ['ecs.u2a', 'ecs.c9a', 'ecs.c8a', 'ecs.c7a', 'ecs.c6a'];
// 规格族优先级：AMD 计算型按代数新到旧，其次其他 AMD，最后其他。
const familyRank = item => {
  const family = String(item.instanceTypeFamily || '');
  const index = AMD_ORDER.indexOf(family);
  if (index >= 0) return index;
  if (/^ecs\.[cgr]\d+a$/i.test(family)) return AMD_ORDER.length;
  return AMD_ORDER.length + 1;
};

function fail(code, message, hint, exitCode = 2) {
  throw Object.assign(new Error(message), { code, hint, exitCode });
}

function newInstanceName() {
  return 'p7-' + randomBytes(3).toString('hex');
}

function options(flags) {
  const { region = 'cn-shanghai', zone, name = newInstanceName(), spec = 'small' } = flags;
  if ((flags.plan !== undefined && flags.plan !== true) ||
      (flags.yes !== undefined && flags.yes !== true) || (flags.plan && flags.yes)) {
    fail('InvalidOptions', '确认选项不正确。', '请单独使用 --plan 或 --yes，选项后无需填写值。');
  }
  if (typeof region !== 'string' || !/^[a-z0-9-]+$/.test(region) ||
      (zone !== undefined && (typeof zone !== 'string' || !zone.startsWith(region + '-') || !/^[a-z0-9-]+$/.test(zone))) ||
      typeof name !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.:-]{1,127}$/.test(name) ||
      !SPEC_MEMORY.has(spec)) {
    fail('InvalidOptions', '主机参数不正确。',
      '检查区域、可用区、实例名称，规格档位为 small（2C2G）/ medium（2C4G）/ large（2C8G）。');
  }
  return { region, zone, name, spec, bandwidth: MAX_BANDWIDTH };
}

function errorDetail(error) {
  const detail = describeError(error);
  return {
    code: detail.code,
    message: error.hint || error.code === 'PlanMismatch' ? detail.message : '操作失败。',
    hint: error.hint || detail.hint || (error.code === 'PlanMismatch' ? '使用重新生成的确认命令。' : '检查阿里云控制台中的资源状态及当前凭据的权限。')
  };
}

export async function accountId(credentials) {
  const client = new openapi.default(new openapi.Config({
    accessKeyId: credentials.accessKeyId,
    accessKeySecret: credentials.accessKeySecret,
    securityToken: credentials.securityToken,
    endpoint: 'sts.aliyuncs.com', connectTimeout: 10000, readTimeout: 20000
  }));
  const response = await client.doRPCRequest(
    'GetCallerIdentity', '2015-04-01', 'HTTPS', 'POST', 'AK', 'json',
    new openapi.OpenApiRequest({}), {}
  );
  if (!response.body?.AccountId) {
    fail('AccountUnknown', '无法确认阿里云账号。', '检查当前凭据能否调用 STS GetCallerIdentity。');
  }
  return response.body.AccountId;
}

export function caller(client, pkg, regionId) {
  return async (api, params = {}, remaining) => {
    const method = api[0].toLowerCase() + api.slice(1);
    const request = buildRequest(pkg, api, { regionId, ...params });
    const response = remaining === undefined
      ? await client[method](request)
      : await client[method + 'WithOptions'](request, {
        connectTimeout: Math.min(5000, remaining / 2), readTimeout: Math.floor(remaining / 2)
      });
    return response.body;
  };
}

async function findNamed(query, match) {
  for (let pageNumber = 1; ; pageNumber += 1) {
    const { items, total } = await query({ pageNumber, pageSize: 50 });
    const found = items.find(match);
    if (found || !items.length || pageNumber * 50 >= (total ?? items.length)) return found;
  }
}

function networkQueries(ecs, vpc, zone) {
  const switchName = NETWORK_NAME + '-' + zone;
  return {
    vpc: () => findNamed(async page => {
      const body = await vpc('DescribeVpcs', { ...page, vpcName: NETWORK_NAME });
      return { items: body.vpcs?.vpc || [], total: body.totalCount };
    }, item => item.vpcName === NETWORK_NAME),
    vswitch: vpcId => findNamed(async page => {
      const body = await vpc('DescribeVSwitches', { ...page, vpcId, vSwitchName: switchName });
      return { items: body.vSwitches?.vSwitch || [], total: body.totalCount };
    }, item => item.vSwitchName === switchName && item.vpcId === vpcId && item.zoneId === zone),
    group: vpcId => findNamed(async page => {
      const body = await ecs('DescribeSecurityGroups', { ...page, vpcId, securityGroupName: NETWORK_NAME });
      return { items: body.securityGroups?.securityGroup || [], total: body.totalCount };
    }, item => item.securityGroupName === NETWORK_NAME && item.vpcId === vpcId)
  };
}

async function findInstance(ecs, name) {
  return findNamed(async page => {
    const body = await ecs('DescribeInstances', { ...page, instanceName: name });
    return { items: body.instances?.instance || [], total: body.totalCount };
  }, item => item.instanceName === name);
}

async function inventory(ecs, zoneId) {
  const body = await ecs('DescribeAvailableResource', {
    zoneId, destinationResource: 'InstanceType', instanceChargeType: BILLING.instanceChargeType,
    networkCategory: 'vpc'
  });
  return body.availableZones?.availableZone || [];
}

async function availableInstanceTypes(ecs, zoneId) {
  const zones = await inventory(ecs, zoneId);
  const resources = zones.find(item => item.zoneId === zoneId)?.availableResources?.availableResource || [];
  return [...new Set(resources.filter(resource => resource.type === 'InstanceType')
    .flatMap(resource => resource.supportedResources?.supportedResource || [])
    .filter(item => item.status === 'Available' && item.value)
    .map(item => item.value))];
}

async function preferredType(ecs, ids, memory) {
  for (const family of PREFERRED_FAMILIES) {
    const body = await ecs('DescribeInstanceTypes', { instanceTypeFamily: family });
    const hit = (body.instanceTypes?.instanceType || []).find(item =>
      ids.includes(item.instanceTypeId) && item.cpuCoreCount === 2 && item.memorySize === memory);
    if (hit) return hit;
  }
  return null;
}

async function chooseType(ecs, zone, spec) {
  const memory = SPEC_MEMORY.get(spec);
  const ids = await availableInstanceTypes(ecs, zone);
  const preferred = await preferredType(ecs, ids, memory);
  if (preferred) return preferred;
  const candidates = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    let nextToken;
    do {
      const body = await ecs('DescribeInstanceTypes', { instanceTypes: ids.slice(offset, offset + 50), nextToken });
      for (const item of body.instanceTypes?.instanceType || []) {
        const family = String(item.instanceTypeFamily || item.instanceTypeId || '');
        if (/^(ecs\.t|t[56])/i.test(family)) continue;
        if (!/^(x86|x86_64|amd64)$/i.test(item.cpuArchitecture || '')) continue;
        if (!Number.isFinite(item.cpuCoreCount) || !Number.isFinite(item.memorySize)) continue;
        candidates.push(item);
      }
      nextToken = body.nextToken;
    } while (nextToken);
  }
  const distance = item => Math.abs(item.cpuCoreCount / 2 - 1) + Math.abs(item.memorySize / memory - 1);
  candidates.sort((a, b) => distance(a) - distance(b) || familyRank(a) - familyRank(b) ||
    a.instanceTypeId.localeCompare(b.instanceTypeId));
  return candidates[0] || null;
}

async function chooseZone(ecs, spec) {
  const memory = SPEC_MEMORY.get(spec);
  const body = await ecs('DescribeZones', { instanceChargeType: BILLING.instanceChargeType });
  const zones = (body.zones?.zone || []).map(item => item.zoneId);
  let best;
  for (const zoneId of zones) {
    const type = await chooseType(ecs, zoneId, spec);
    if (!type) continue;
    const distance = Math.abs(type.cpuCoreCount / 2 - 1) + Math.abs(type.memorySize / memory - 1);
    if (!best || distance < best.distance ||
        (distance === best.distance && familyRank(type) < familyRank(best.type))) {
      best = { zoneId, type, distance };
    }
    if (distance === 0 && familyRank(type) === 0) break;
  }
  if (!best) fail('NoAvailableZone', '没有可用区能提供所选规格。', '换 --region 或 --spec。');
  return best;
}

async function chooseImage(ecs) {
  // 公共镜像的 imageFamily 形如 acs:ubuntu_24_04_x64，先按族精确查，再按名称前缀兜底。
  for (const imageFamily of ['acs:' + IMAGE_PREFIX, IMAGE_PREFIX]) {
    const body = await ecs('DescribeImages', {
      imageFamily, imageOwnerAlias: 'system', architecture: 'x86_64', status: 'Available', pageSize: 50
    });
    const image = (body.images?.image || []).find(item => item.status === 'Available');
    if (image) return image;
  }
  for (let pageNumber = 1; ; pageNumber += 1) {
    const body = await ecs('DescribeImages', {
      imageOwnerAlias: 'system', oSType: 'linux', architecture: 'x86_64', status: 'Available',
      pageNumber, pageSize: 100
    });
    const images = body.images?.image || [];
    const image = images.find(item => item.imageName?.startsWith(IMAGE_PREFIX) && item.status === 'Available');
    if (image) return image;
    if (images.length < 100) break;
  }
  fail('ImageUnavailable', '未找到可用的 Ubuntu 24.04 x86_64 公共镜像。', '请换区域后重试。');
}

async function specOptions(ecs, zone, current, priceParams) {
  const names = ['small', 'medium', 'large'];
  const rows = [];
  for (const spec of names) {
    try {
      const type = await chooseType(ecs, zone, spec);
      if (!type) {
        rows.push(`${spec} 无货`);
        continue;
      }
      const price = await quote(ecs, { ...priceParams, instanceType: type.instanceTypeId });
      const cost = price?.amount != null ? `¥${Number(price.amount).toFixed(3)}/小时` : '价格未知';
      rows.push(`${spec} ${type.cpuCoreCount}核${type.memorySize}G ${cost}${spec === current ? '（当前）' : ''}`);
    } catch {
      rows.push(`${spec} 不可用`);
    }
  }
  return `规格档位对比：${rows.join('，')}。换档加 --spec medium 或 --spec large 重跑本命令。`;
}

async function quote(ecs, params) {
  try {
    const body = await ecs('DescribePrice', { ...params, priceUnit: 'Hour', amount: 1 });
    const price = body.priceInfo?.price;
    if (price?.tradePrice != null && price.currency) {
      return { amount: price.tradePrice, currency: price.currency, unit: 'hour' };
    }
    fail('PriceUnavailable', '价格未知。', '请在阿里云控制台核对费用。');
  } catch (error) {
    return { estimate: '价格未知', error: errorDetail(error) };
  }
}

async function keyExists(path) {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

const PUBLIC_KEY_FILE = KEY_FILE + '.pub';
const localKeyResource = action => ({ description: `本机 SSH 密钥 ~/.ssh/p7deploy_ed25519（${action}）`, change: '本地准备' });

async function prepareLocalKey() {
  const [hasPrivateKey, hasPublicKey] = await Promise.all([keyExists(KEY_FILE), keyExists(PUBLIC_KEY_FILE)]);
  if (hasPrivateKey && hasPublicKey) return;

  const directory = dirname(KEY_FILE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(directory, '.p7deploy-'));
  const key = join(temporary, 'key');
  try {
    if (hasPrivateKey) {
      // 公钥可以从原私钥恢复，已开通的主机仍可使用这把私钥。
      const { stdout } = await sshKeygen('ssh-keygen', ['-y', '-P', '', '-f', KEY_FILE], { timeout: 10000 });
      await writeFile(key + '.pub', stdout);
    } else {
      await sshKeygen('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key], { timeout: 10000 });
      await chmod(key, 0o600);
      // 排他写入私钥，避免覆盖另一个进程刚生成的密钥。
      await link(key, KEY_FILE);
    }
    await rename(key + '.pub', PUBLIC_KEY_FILE);
    return localKeyResource(hasPrivateKey ? '恢复公钥' : '新建');
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const normalizeFingerprint = value => value.replace(/^MD5:/i, '').replaceAll(':', '').toLowerCase();

async function resolveKey(ecs) {
  const { stdout } = await sshKeygen('ssh-keygen', ['-E', 'md5', '-lf', PUBLIC_KEY_FILE]);
  const fingerprint = normalizeFingerprint(stdout.trim().split(/\s+/)[1] || '');
  const publicKeyBody = (await readFile(PUBLIC_KEY_FILE, 'utf8')).trim();
  const publicKey = Buffer.from(publicKeyBody.split(/\s+/)[1], 'base64');
  const localKeyHash = createHash('sha256').update(publicKey).digest('hex');
  const pageSize = 50;
  const keys = [];
  for (let pageNumber = 1; ; pageNumber += 1) {
    const body = await ecs('DescribeKeyPairs', { pageNumber, pageSize });
    const items = body.keyPairs?.keyPair || [];
    keys.push(...items);
    if (!items.length || (body.totalCount == null ? items.length < pageSize : keys.length >= body.totalCount)) break;
  }
  const matching = keys.find(item => fingerprint && normalizeFingerprint(item.keyPairFingerPrint || '') === fingerprint);
  const name = matching?.keyPairName ?? (keys.some(item => item.keyPairName === KEY_NAME)
    ? `${KEY_NAME}-${localKeyHash.slice(0, 8)}`
    : KEY_NAME);
  return { name, fingerprint, localKeyHash, publicKeyBody, imported: Boolean(matching) };
}

async function ensureKey(ecs, key) {
  if (key.imported) return;
  try {
    await ecs('ImportKeyPair', { keyPairName: key.name, publicKeyBody: key.publicKeyBody });
  } catch (error) {
    const detail = describeError(error);
    fail(detail.code, `阿里云未能导入密钥对 ${key.name}。${detail.message}`, detail.hint ||
      '请核对当前区域是否接受 Ed25519，以及是否已有同名密钥对。');
  }
}

async function poll(seconds, check, code, hint) {
  const deadline = Date.now() + seconds * 1000;
  while (deadline - Date.now() >= 2) {
    const started = Date.now();
    const result = await check(deadline - started);
    if (result && Date.now() <= deadline) return result;
    await delay(Math.max(0, Math.min(started + 5000, deadline) - Date.now()));
  }
  fail(code, '等待资源就绪超时。', hint, 3);
}

async function availableNetwork(vpc, kind, id) {
  return poll(60, async remaining => {
    if (kind === 'VPC') {
      const body = await vpc('DescribeVpcs', { vpcId: id }, remaining);
      return body.vpcs?.vpc?.some(item => item.vpcId === id && item.status === 'Available');
    }
    const body = await vpc('DescribeVSwitches', { vSwitchId: id }, remaining);
    return body.vSwitches?.vSwitch?.some(item => item.vSwitchId === id && item.status === 'Available');
  }, 'NetworkTimeout', `请在控制台检查 ${kind} ${id} 的状态，再重试。`);
}

async function missingPorts(ecs, group) {
  if (!group) return PORTS;
  const body = await ecs('DescribeSecurityGroupAttribute', { securityGroupId: group.securityGroupId });
  return PORTS.filter(port => !body.permissions?.permission?.some(rule =>
    rule.direction?.toLowerCase() !== 'egress' && rule.sourceCidrIp === '0.0.0.0/0' && rule.ipProtocol?.toLowerCase() === 'tcp' &&
    rule.portRange === `${port}/${port}` && rule.policy?.toLowerCase() !== 'drop'));
}

async function ensureNetwork(ecs, vpc, zone, found, ports) {
  const vpcId = found.vpc?.vpcId || (await vpc('CreateVpc', {
    vpcName: NETWORK_NAME, cidrBlock: '192.168.0.0/16'
  })).vpcId;
  if (found.vpc?.status !== 'Available') await availableNetwork(vpc, 'VPC', vpcId);

  const vSwitchId = found.vswitch?.vSwitchId || (await vpc('CreateVSwitch', {
    vpcId, zoneId: zone, vSwitchName: NETWORK_NAME + '-' + zone, cidrBlock: '192.168.0.0/24'
  })).vSwitchId;
  if (found.vswitch?.status !== 'Available') await availableNetwork(vpc, '交换机', vSwitchId);

  const securityGroupId = found.group?.securityGroupId || (await ecs('CreateSecurityGroup', {
    vpcId, securityGroupName: NETWORK_NAME
  })).securityGroupId;
  for (const port of ports) {
    // 新建的安全组可能尚未就绪，短暂重试几次。
    let lastError;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await ecs('AuthorizeSecurityGroup', {
          securityGroupId, ipProtocol: 'tcp', portRange: `${port}/${port}`, sourceCidrIp: '0.0.0.0/0'
        });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        if (!/InvalidSecurityGroup|not.?found|does not exist/i.test(`${error.code} ${error.message}`)) throw error;
        await delay(2000);
      }
    }
    if (lastError) throw lastError;
  }
  return { vSwitchId, securityGroupId };
}

// 仅新建实例写入远端归属清单，复用实例保留原有归属。
const HOST_USER_DATA = Buffer.from(`#cloud-config
write_files:
  - path: /srv/.p7deploy/host.json
    permissions: '0600'
    content: '{"marker":"p7deploy","created_by":true,"projects":[]}'
`).toString('base64');

async function launch(ecs, params) {
  if (await findInstance(ecs, params.instanceName)) {
    fail('InstanceChanged', '同名实例已出现。', '请重新查看计划。');
  }
  const request = { ...params, clientToken: randomUUID() };
  let body;
  try {
    body = await ecs('RunInstances', request);
  } catch (error) {
    if (!/timeout|timed out|ETIMEDOUT/i.test(`${error.code} ${error.name} ${error.message}`)) throw error;
    const recovered = await findInstance(ecs, params.instanceName);
    if (recovered) return { id: recovered.instanceId, reused: true };
    // 同一次创建请求重试时沿用令牌，避免首次请求迟到而重复创建。
    body = await ecs('RunInstances', request);
  }
  const id = body.instanceIdSets?.instanceIdSet?.[0];
  if (!id) fail('InstanceIdMissing', '创建响应未返回实例 ID。', '请先在控制台按实例名称核对创建结果。', 3);
  return { id, reused: false };
}

function probe(ip, timeout) {
  return new Promise(resolve => {
    const socket = createConnection({ host: ip, port: 22 });
    const finish = result => {
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.setTimeout(Math.min(timeout, 5000), () => finish(false));
  });
}

async function ready(ecs, id) {
  const instance = await poll(120, async remaining => {
    const body = await ecs('DescribeInstances', { instanceIds: JSON.stringify([id]) }, remaining);
    const item = body.instances?.instance?.find(entry => entry.instanceId === id);
    if (item?.status === 'Running' && item.publicIpAddress?.ipAddress?.[0]) return item;
  }, 'InstanceTimeout', `请在控制台检查实例 ${id} 的运行状态和公网 IP，再重试。`);
  return instance.publicIpAddress.ipAddress[0];
}

async function waitForSsh(ip, id) {
  await poll(60, remaining => probe(ip, remaining), 'SshTimeout',
    `请核对实例 ${id} 的安全组和 SSH 服务（公网 IP ${ip}）。`);
  // 端口通了不等于能登录：云初始化写 authorized_keys 可能还要几十秒。
  await poll(150, async () => {
    try {
      await runScript({ host: ip, user: 'root', key: KEY_FILE }, "printf 'SSH_OK=yes\\n'", 15_000);
      return true;
    } catch (error) {
      if (error.hostKeyChanged) {
        fail('SshHostKeyChanged', '实例的 SSH 指纹与本地记录不一致（公网 IP 常被回收再分配）。',
          `先运行 ssh-keygen -R ${ip}，然后运行 p7deploy bootstrap --host ${ip} 继续初始化。`);
      }
      return false;
    }
  }, 'SshAuthTimeout',
    `实例 ${id} 的 22 端口已通但登录失败。请核对密钥对与安全组，稍后运行 p7deploy bootstrap --host ${ip} 继续初始化。`);
}

function planLines(plan) {
  return [
    `阿里云账号 ${plan.accountId} / ${plan.region} / ${plan.zone}`,
    ...plan.resources.map(item => {
      if (item.change) return item.description;
      if (item.id) return `复用 ${item.description}（${item.id}）`;
      return `${plan.reused ? '未登记' : '新建'} ${item.description}`;
    }),
    `规格 ${plan.instanceType}${plan.cpu && plan.memoryGiB ? '（' + plan.cpu + ' vCPU / ' + plan.memoryGiB + ' GiB）' : ''}，镜像 ${plan.image}`,
    `公网带宽 ${plan.bandwidth} Mbps（${plan.charge}）`,
    plan.impact,
    plan.price.amount != null
      ? `预估费用 ${plan.price.amount} ${plan.price.currency}/小时`
      : plan.price.estimate,
    ...(plan.systemDisk ? [`系统盘 ${plan.systemDisk.category} / ${plan.systemDisk.size} GiB`] : []),
    ...(plan.price.error ? [`${plan.price.error.code} — ${plan.price.error.hint}`] : [])
  ];
}

export async function run({ flags }) {
  try {
    const settings = options(flags);
    const credentials = requireCredentials(await loadCredentials());
    const clients = createClients(credentials, settings.region);
    const ecs = caller(clients.ecs, ecsPkg, settings.region);
    const vpc = caller(clients.vpc, vpcPkg, settings.region);
    const [account, instance] = await Promise.all([accountId(credentials), findInstance(ecs, settings.name)]);
    if (flags.name === undefined && instance) {
      do {
        settings.name = newInstanceName();
      } while (await findInstance(ecs, settings.name));
    }
    const existing = flags.name === undefined ? undefined : instance;
    if (!existing && typeof flags.name === 'string' && !/^p7-/i.test(flags.name)) {
      process.stderr.write('提示：主机名建议省略 --name，由工具生成 p7-xxxxxx。一台主机可以跑多个应用，不要用项目名。\n');
    }
    const bootstrapPlan = flags.bootstrap && !existing ? bootstrapResources() : null;
    const reuseNotice = '复用现有主机，已忽略 --bootstrap。';
    if (flags.bootstrap && existing) process.stderr.write(reuseNotice + '\n');
    const found = {};
    const localKeyChange = existing ? undefined : await prepareLocalKey();
    let ports, image, type;
    let zone = existing?.zoneId || settings.zone;
    if (!zone) {
      const picked = await chooseZone(ecs, settings.spec);
      zone = picked.zoneId;
      type = picked.type;
    }
    const queries = networkQueries(ecs, vpc, zone);
    if (!existing) {
      [found.vpc, found.key] = await Promise.all([queries.vpc(), resolveKey(ecs)]);
      if (found.vpc) {
        [found.vswitch, found.group] = await Promise.all([
          queries.vswitch(found.vpc.vpcId), queries.group(found.vpc.vpcId)
        ]);
      }
      ports = await missingPorts(ecs, found.group);
      image = await chooseImage(ecs);
      if (!type) type = await chooseType(ecs, zone, settings.spec);
      if (!type) fail('NoAvailableType', '所选可用区没有合适规格。', '换 --zone，或改用 --spec medium。');
    }

    const instanceType = existing?.instanceType || type?.instanceTypeId;
    const imageId = existing?.imageId || image?.imageId;
    const bandwidth = existing ? existing.internetMaxBandwidthOut ?? '未知' : settings.bandwidth;
    const priceParams = {
      zoneId: zone, instanceType, imageId, internetChargeType: BILLING.internetChargeType,
      internetMaxBandwidthOut: settings.bandwidth, systemDisk: DISK
    };
    const plan = {
      mode: 'plan', command: 'host new', instanceName: settings.name, spec: settings.spec, systemDisk: existing ? undefined : DISK, accountId: account, region: settings.region, zone, instanceType,
      cpu: type?.cpuCoreCount ?? existing?.cpu, memoryGiB: type?.memorySize ?? (existing?.memory ? existing.memory / 1024 : undefined),
      image: image ? `${image.imageName}（${imageId}）` : imageId,
      bandwidth, reused: Boolean(existing),
      charge: existing?.internetChargeType ?? (existing ? '计费方式未知' : '按流量计费'), resources: [],
      impact: existing ? '复用实例，新增费用为零。'
        : '新实例和系统盘按量计费，公网按流量计费（只按实际出流量收费）。',
      price: existing ? { amount: 0, currency: 'CNY', unit: 'hour' } : await quote(ecs, priceParams)
    };
    if (!existing) {
      if (localKeyChange) plan.resources.push(localKeyChange);
      const key = found.key;
      plan.resources.push(
        { description: 'VPC p7-default ' + (found.vpc?.cidrBlock || '192.168.0.0/16'), id: found.vpc?.vpcId },
        { description: `交换机 p7-default-${zone} ${found.vswitch?.cidrBlock || '192.168.0.0/24'}`, id: found.vswitch?.vSwitchId },
        { description: `安全组 p7-default${ports.length ? '，新增公网 TCP 放行 ' + ports.join('/') : ''}`, id: found.group?.securityGroupId },
        {
          description: key.imported ? '密钥对' : `将导入为本机专用密钥对 ${key.name}`,
          change: key.imported ? undefined : '导入',
          id: key.imported ? key.name : undefined, fingerprint: key.fingerprint, localKeyHash: key.localKeyHash
        }
      );
    } else {
      plan.resources.push(
        { description: 'VPC', id: existing.vpcAttributes?.vpcId },
        { description: '交换机', id: existing.vpcAttributes?.vSwitchId },
        { description: '安全组', id: existing.securityGroupIds?.securityGroupId?.slice().sort().join(', ') },
        { description: '密钥对', id: existing.keyPairName }
      );
    }
    plan.resources.push({ description: '实例 ' + settings.name, id: existing?.instanceId });
    if (bootstrapPlan) {
      plan.resources.push(...bootstrapPlan.map(description => ({ description, change: '初始化' })));
      plan.impact += ' 包含初始化新主机（装 Docker、开 80/443、启反向代理）。初始化不额外收费，只可能产生下载流量。';
    }
    const command = `p7deploy host new --region ${settings.region}${settings.zone ? ` --zone ${settings.zone}` : ''} --name ${settings.name} --spec ${settings.spec}${bootstrapPlan ? ' --bootstrap' : ''}`;
    let approvalFlags = flags;
    if (!existing && !localKeyChange && flags['approve-plan']) {
      // 首次计划已完成本地密钥准备，确认时只允许这一条资源显示发生变化。
      for (const action of ['新建', '恢复公钥']) {
        const previous = { ...plan, resources: [localKeyResource(action), ...plan.resources] };
        if (flags['approve-plan'] === hostPlanToken(previous)) {
          approvalFlags = { ...flags, 'approve-plan': hostPlanToken(plan) };
          break;
        }
      }
    }
    const lines = planLines(plan);
    if (!existing) {
      // 只在计划文本里给出三档对比，不进入计划对象，避免影响确认令牌。
      lines.push(await specOptions(ecs, zone, settings.spec, priceParams));
    }
    if (!approveHostPlan(plan, approvalFlags, command, lines)) {
      // 只输出计划：需要用户确认后带令牌重跑。
      process.exitCode = 2;
      return;
    }

    let result = existing && { id: existing.instanceId, reused: true };
    if (!result) {
      if (bootstrapPlan) process.stderr.write('正在创建主机。\n');
      await ensureKey(ecs, found.key);
      const network = await ensureNetwork(ecs, vpc, zone, found, ports);
      result = await launch(ecs, {
        ...priceParams, ...network, ...BILLING, instanceName: settings.name, keyPairName: found.key.name,
        amount: 1, deletionProtection: true, userData: HOST_USER_DATA
      });
    }
    const ip = await ready(ecs, result.id);
    if (bootstrapPlan) process.stderr.write(`公网 IP ${ip}，等待 SSH 就绪。\n`);
    const createdBy = !result.reused || await runScript({ host: ip, user: 'root', key: KEY_FILE }, `
python3 - <<'PYCODE'
import json
with open('/srv/.p7deploy/host.json') as file:
    metadata = json.load(file)
if isinstance(metadata, dict) and metadata.get('created_by') is True:
    print('CREATED=yes')
PYCODE
`, 15_000).then(fields => fields.get('CREATED') === 'yes', () => false);
    try {
      await updateHosts(hosts => {
        const previous = hosts[settings.name];
        const same = previous?.instanceId === result.id && previous.region === settings.region &&
          previous.accountId === account;
        hosts[settings.name] = {
          name: settings.name, instanceId: result.id, ip, region: settings.region, zone,
          instanceType, accountId: account, createdBy,
          createdAt: (same && previous.createdAt) || new Date().toISOString(),
          projects: same ? previous.projects ?? [] : []
        };
      });
    } catch (error) {
      fail('HostInventoryWriteFailed', `实例 ${result.id}（${ip}）已可用，但本地主机清单登记失败。`,
        `可重试 host new 同名补登记。${error.message}`, 4);
    }
    await waitForSsh(ip, result.id);
    let initialization;
    let message = `${result.reused ? '复用' : '新建'} 实例 ${result.id}，公网 IP ${ip}，TCP 22 已就绪。`;
    if (bootstrapPlan && result.reused) process.stderr.write(reuseNotice + '\n');
    if (bootstrapPlan && !result.reused) {
      try {
        initialization = await bootstrap({
          flags: { host: ip, key: KEY_FILE, json: flags.json },
          approvedResources: bootstrapPlan
        });
      } catch (error) {
        process.stderr.write(`主机已创建但初始化未完成：${error.hint || error.message}\n`);
        process.stderr.write(`稍后运行 p7deploy bootstrap --host ${ip} 继续初始化。\n`);
        process.exitCode = 3;
        initialization = { ready: false };
      }
      message += initialization.ready ? ' 主机初始化已完成。' : ' 主机初始化未完成。';
    }
    process.stdout.write(flags.json
      ? JSON.stringify({ ...result, region: settings.region, ip, bootstrap: initialization }) + '\n'
      : message + '\n');
  } catch (error) {
    const detail = errorDetail(error);
    process.stderr.write(flags.json
      ? JSON.stringify({ error: detail }) + '\n'
      : `${detail.message}（${detail.code}） — ${detail.hint}\n`);
    process.exitCode = error.exitCode || 3;
  }
}

// 实现说明
// accountId 用 GetCallerIdentity 绑定计划账号。
// chooseZone 用 DescribeZones；inventory 用 DescribeAvailableResource 查可用区和规格库存。
// chooseType 用 DescribeInstanceTypes 查规格的 CPU、内存、架构和规格族。
// chooseImage 用 DescribeImages 查公共镜像；quote 用 DescribePrice 估价。
// networkQueries 用 DescribeVpcs、DescribeVSwitches、DescribeSecurityGroups 按名查找。
// availableNetwork 用 DescribeVpcs 和 DescribeVSwitches 按 ID 查就绪状态。
// ensureNetwork 用 CreateVpc、CreateVSwitch、CreateSecurityGroup、AuthorizeSecurityGroup。
// missingPorts 用 DescribeSecurityGroupAttribute 查已有入方向规则。
// resolveKey 用 DescribeKeyPairs；ensureKey 用 ImportKeyPair。
// findInstance 和 ready 用 DescribeInstances 查重和验收；launch 用 RunInstances。
// 账号、区域库存、镜像与报价、密钥格式和指纹、云资源创建及复用、超时对账、
// 公网 IP 分配和 TCP 22 连通都需要在具备凭据与相应权限的环境中验证。

import { loadCredentials, requireCredentials } from '../credentials.js';
import { createClients, describeError, buildRequest, ecsPkg, vpcPkg, dnsPkg } from '../providers/aliyun/client.js';

async function safe(fn, label, errors) {
  try {
    return await fn();
  } catch (error) {
    const detail = describeError(error);
    errors.push({ label, ...detail });
    return null;
  }
}

const MAX_PAGES = 50;

async function listPages(client, pkg, name, params, pageSize, select, label, resource, errors) {
  const method = name[0].toLowerCase() + name.slice(1);
  const items = [];
  for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
    try {
      const { body } = await client[method](buildRequest(pkg, name, { ...params, pageNumber, pageSize }));
      const rows = select(body) ?? [];
      items.push(...rows);
      if (rows.length < pageSize || (body.totalCount != null && items.length >= body.totalCount)) return items;
    } catch (error) {
      const detail = describeError(error);
      errors.push({ label, ...detail, message: `${resource} 列表不完整：第 ${pageNumber} 页失败（${detail.message}）` });
      return items;
    }
  }
  errors.push({ label, code: 'PageLimitReached', message: `${resource} 列表不完整：已达到 ${MAX_PAGES} 页上限`, hint: null });
  return items;
}

function lines(title) {
  return [`\n${title}`];
}

export async function run({ flags }) {
  const credentials = requireCredentials(await loadCredentials());
  const region = flags.region || 'cn-shanghai';
  const json = Boolean(flags.json);
  const { ecs, vpc, dns } = createClients(credentials, region);
  const errors = [];

  const domains = await listPages(dns, dnsPkg, 'DescribeDomains', {}, 100,
    body => body.domains?.domain, 'dns DescribeDomains', '域名', errors);
  const instances = await listPages(ecs, ecsPkg, 'DescribeInstances', { regionId: region }, 100,
    body => body.instances?.instance, 'ecs DescribeInstances', '主机', errors);
  const vpcs = await listPages(vpc, vpcPkg, 'DescribeVpcs', { regionId: region }, 50,
    body => body.vpcs?.vpc, 'vpc DescribeVpcs', 'VPC', errors);
  const vswitches = await listPages(vpc, vpcPkg, 'DescribeVSwitches', { regionId: region }, 50,
    body => body.vSwitches?.vSwitch, 'vpc DescribeVSwitches', '交换机', errors);
  const groups = await listPages(ecs, ecsPkg, 'DescribeSecurityGroups', { regionId: region }, 50,
    body => body.securityGroups?.securityGroup, 'ecs DescribeSecurityGroups', '安全组', errors);
  const keyPairs = await listPages(ecs, ecsPkg, 'DescribeKeyPairs', { regionId: region }, 50,
    body => body.keyPairs?.keyPair, 'ecs DescribeKeyPairs', '密钥对', errors);

  const domainList = domains.map(item => ({
    name: item.domainName,
    id: item.domainId,
    records: item.recordCount
  }));

  const instanceList = instances.map(item => ({
    id: item.instanceId,
    name: item.instanceName,
    type: item.instanceType,
    status: item.status,
    zone: item.zoneId,
    ip: item.publicIpAddress?.ipAddress?.[0] || null,
    securityGroups: item.securityGroupIds?.securityGroupId || []
  }));

  const vpcList = vpcs.map(item => ({
    id: item.vpcId,
    name: item.vpcName,
    cidr: item.cidrBlock
  }));

  const vswitchList = vswitches.map(item => ({
    id: item.vSwitchId,
    name: item.vSwitchName,
    zone: item.zoneId,
    cidr: item.cidrBlock,
    vpc: item.vpcId
  }));

  const groupList = [];
  for (const item of groups) {
    const detail = await safe(
      () => ecs.describeSecurityGroupAttribute(
        buildRequest(ecsPkg, 'DescribeSecurityGroupAttribute', {
          regionId: region,
          securityGroupId: item.securityGroupId
        })
      ),
      `ecs DescribeSecurityGroupAttribute ${item.securityGroupId}`,
      errors
    );
    const permissions = detail?.body?.permissions?.permission || [];
    const openPorts = permissions
      .filter(rule => String(rule.sourceCidrIp || '').includes('0.0.0.0/0') && String(rule.ipProtocol || '').toLowerCase() === 'tcp')
      .map(rule => rule.portRange);
    groupList.push({
      id: item.securityGroupId,
      name: item.securityGroupName,
      vpc: item.vpcId,
      openFromAny: openPorts
    });
  }

  const keyList = keyPairs.map(item => ({
    name: item.keyPairName,
    fingerprint: item.keyPairFingerPrint
  }));

  const ours = name => String(name || '').startsWith('p7-');

  const reusable = [];
  const toCreate = [];

  const ourVpc = vpcList.find(item => ours(item.name));
  if (ourVpc) reusable.push(`VPC ${ourVpc.id}（${ourVpc.name}，${ourVpc.cidr}）`);
  else toCreate.push('VPC p7-default（192.168.0.0/16）');

  const ourSwitch = ourVpc ? vswitchList.find(item => item.vpc === ourVpc.id && ours(item.name)) : null;
  if (ourSwitch) reusable.push(`交换机 ${ourSwitch.id}（${ourSwitch.zone}）`);
  else toCreate.push(`交换机 p7-default（${vswitchList[0]?.zone || '自动选可用区'}）`);

  const ourGroup = groupList.find(
    group => ours(group.name) && group.openFromAny.includes('80/80') && group.openFromAny.includes('443/443')
  );
  if (ourGroup) reusable.push(`安全组 ${ourGroup.id}（已放行 80/443）`);
  else toCreate.push('安全组 p7-default（放行 22/80/443）');

  if (keyList.some(key => key.name === 'p7-deploy')) reusable.push('密钥对 p7-deploy');
  else toCreate.push('密钥对 p7-deploy（导入本机公钥）');

  const notes = [];
  if (vpcList.length && !ourVpc) notes.push(`现有 ${vpcList.length} 个 VPC 属于其他服务，默认不接入`);
  if (!domainList.length) notes.push('账号下没有域名，域名与证书要用户手动完成');

  const decisions = [];
  const ourHosts = instanceList.filter(item => ours(item.name));
  if (ourHosts.length) {
    decisions.push(`有 ${ourHosts.length} 台 p7- 主机可复用`);
  } else if (instanceList.length) {
    decisions.push(`现有 ${instanceList.length} 台主机都不是本工具创建的：复用其中一台，还是新建`);
  } else {
    decisions.push('没有主机，需要新建（会先出 plan）');
  }

  if (json) {
    process.stdout.write(`${JSON.stringify({ region, domains: domainList, instances: instanceList, vpcs: vpcList, vswitches: vswitchList, securityGroups: groupList, keyPairs: keyList, errors, reusable, toCreate, notes, decisions }, null, 2)}\n`);
    return;
  }

  const out = [
    `区域：${region}`,
    ...lines('域名（本账号 DNS 托管）'),
    ...(domainList.length
      ? domainList.map(d => `  ${d.name}  记录 ${d.records ?? '?'}`)
      : ['  （无）']),
    ...lines('主机'),
    ...(instanceList.length
      ? instanceList.map(i => `  ${i.id}  ${i.type}  ${i.status}  ${i.ip || '无公网IP'}  ${i.zone || ''}`)
      : ['  （无）']),
    ...lines('网络'),
    ...(vpcList.length ? vpcList.map(v => `  ${v.id}  ${v.cidr}`) : ['  （无）']),
    ...vswitchList.map(s => `  交换机 ${s.id}  ${s.zone}  ${s.cidr}`),
    ...lines('安全组'),
    ...(groupList.length
      ? groupList.map(g => `  ${g.id}  对 0.0.0.0/0 放行：${g.openFromAny.length ? g.openFromAny.join(', ') : '无'}`)
      : ['  （无）']),
    ...lines('密钥对'),
    ...(keyList.length ? keyList.map(k => `  ${k.name}  ${k.fingerprint || ''}`) : ['  （无）']),
    '',
    '结论',
    `  可复用：${reusable.length ? reusable.join('、') : '无'}`,
    `  待创建：${toCreate.length ? toCreate.join('、') : '无'}`,
    ...(notes.length ? [`  注意：${notes.join('；')}`] : []),
    `  需要你定：${decisions.join('；')}`
  ];

  if (errors.length) {
    out.push('', '部分接口失败：');
    for (const item of errors) {
      out.push(`  ${item.label}  ${item.code} ${item.message}${item.hint ? ` — ${item.hint}` : ''}`);
    }
  }

  process.stdout.write(`${out.join('\n')}\n`);
}

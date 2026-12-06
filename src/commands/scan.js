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

function lines(title) {
  return [`\n${title}`];
}

export async function run({ flags }) {
  const credentials = requireCredentials(await loadCredentials());
  const region = flags.region || 'cn-shanghai';
  const json = Boolean(flags.json);
  const { ecs, vpc, dns } = createClients(credentials, region);
  const errors = [];

  const domains = await safe(
    () => dns.describeDomains(buildRequest(dnsPkg, 'DescribeDomains', { PageSize: 100 })),
    'dns DescribeDomains',
    errors
  );
  const instances = await safe(
    () => ecs.describeInstances(buildRequest(ecsPkg, 'DescribeInstances', { RegionId: region, PageSize: 100 })),
    'ecs DescribeInstances',
    errors
  );
  const vpcs = await safe(
    () => vpc.describeVpcs(buildRequest(vpcPkg, 'DescribeVpcs', { RegionId: region, PageSize: 50 })),
    'vpc DescribeVpcs',
    errors
  );
  const vswitches = await safe(
    () => vpc.describeVSwitches(buildRequest(vpcPkg, 'DescribeVSwitches', { RegionId: region, PageSize: 50 })),
    'vpc DescribeVSwitches',
    errors
  );
  const groups = await safe(
    () => ecs.describeSecurityGroups(buildRequest(ecsPkg, 'DescribeSecurityGroups', { RegionId: region, PageSize: 50 })),
    'ecs DescribeSecurityGroups',
    errors
  );
  const keyPairs = await safe(
    () => ecs.describeKeyPairs(buildRequest(ecsPkg, 'DescribeKeyPairs', { RegionId: region, PageSize: 50 })),
    'ecs DescribeKeyPairs',
    errors
  );

  const domainList = (domains?.body?.domains?.domain || []).map(item => ({
    name: item.domainName,
    id: item.domainId,
    records: item.recordCount
  }));

  const instanceList = (instances?.body?.instances?.instance || []).map(item => ({
    id: item.instanceId,
    name: item.instanceName,
    type: item.instanceType,
    status: item.status,
    zone: item.zoneId,
    ip: item.publicIpAddress?.ipAddress?.[0] || null,
    securityGroups: item.securityGroupIds?.securityGroupId || []
  }));

  const vpcList = (vpcs?.body?.vpcs?.vpc || []).map(item => ({
    id: item.vpcId,
    name: item.vpcName,
    cidr: item.cidrBlock
  }));

  const vswitchList = (vswitches?.body?.vSwitches?.vSwitch || []).map(item => ({
    id: item.vSwitchId,
    zone: item.zoneId,
    cidr: item.cidrBlock,
    vpc: item.vpcId
  }));

  const groupList = [];
  for (const item of groups?.body?.securityGroups?.securityGroup || []) {
    const detail = await safe(
      () => ecs.describeSecurityGroupAttribute(
        buildRequest(ecsPkg, 'DescribeSecurityGroupAttribute', {
          RegionId: region,
          SecurityGroupId: item.securityGroupId
        })
      ),
      `ecs DescribeSecurityGroupAttribute ${item.securityGroupId}`,
      errors
    );
    const permissions = detail?.body?.permissions?.permission || [];
    const openPorts = permissions
      .filter(rule => String(rule.sourceCidrIp || '').includes('0.0.0.0/0') && rule.ipProtocol === 'tcp')
      .map(rule => rule.portRange);
    groupList.push({
      id: item.securityGroupId,
      name: item.securityGroupName,
      vpc: item.vpcId,
      openFromAny: openPorts
    });
  }

  const keyList = (keyPairs?.body?.keyPairs?.keyPair || []).map(item => ({
    name: item.keyPairName,
    fingerprint: item.keyPairFingerPrint
  }));

  const reusable = [];
  if (vpcList.length) reusable.push(`VPC ${vpcList[0].id}（${vpcList[0].cidr}）`);
  if (vswitchList.length) reusable.push(`交换机 ${vswitchList[0].id}（${vswitchList[0].zone}）`);
  const openGroup = groupList.find(group => group.openFromAny.includes('80/80') && group.openFromAny.includes('443/443'));
  if (openGroup) reusable.push(`安全组 ${openGroup.id}（已放行 80/443）`);
  if (keyList.some(key => key.name === 'p7-deploy')) reusable.push('密钥对 p7-deploy');

  const missing = [];
  if (!groupList.some(group => group.openFromAny.includes('80/80'))) missing.push('没有安全组放行 80');
  if (!groupList.some(group => group.openFromAny.includes('443/443'))) missing.push('没有安全组放行 443');
  if (!keyList.some(key => key.name === 'p7-deploy')) missing.push('没有 p7-deploy 密钥对（会在 host new 时导入）');
  if (!domainList.length) missing.push('账号下没有域名，域名与证书要用户手动完成');

  const decisions = [];
  if (instanceList.length) {
    decisions.push(`已有 ${instanceList.length} 台主机，可复用其中一台，也可新建`);
  } else {
    decisions.push('没有主机，需要新建（会先出 plan）');
  }

  if (json) {
    process.stdout.write(`${JSON.stringify({ region, domains: domainList, instances: instanceList, vpcs: vpcList, vswitches: vswitchList, securityGroups: groupList, keyPairs: keyList, errors, reusable, missing, decisions }, null, 2)}\n`);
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
    `  需要补：${missing.length ? missing.join('；') : '无'}`,
    `  需要你定：${decisions.join('；')}`
  ];

  if (errors.length) {
    out.push('', '部分接口失败：');
    for (const item of errors) {
      out.push(`  ${item.label}  ${item.code}${item.hint ? ` — ${item.hint}` : ''}`);
    }
  }

  process.stdout.write(`${out.join('\n')}\n`);
}

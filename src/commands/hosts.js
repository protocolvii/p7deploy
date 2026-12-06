import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCredentials, requireCredentials } from '../credentials.js';
import { readHosts, updateHosts } from '../hosts.js';
import { createClients, describeError, ecsPkg } from '../providers/aliyun/client.js';
import { accountId, caller } from './host-new.js';

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

function list(hosts, json) {
  if (json) {
    console.log(JSON.stringify({ hosts }));
    return;
  }
  if (!hosts.length) {
    console.log('还没有用本工具创建的主机。');
    return;
  }
  const rows = [
    ['名称', '实例 ID', '区域', '规格', '公网 IP'],
    ...hosts.map(host => [host.name, host.instanceId, host.region, host.instanceType, host.ip])
  ];
  const width = value => [...value].reduce((size, char) => size + (/\p{Script=Han}/u.test(char) ? 2 : 1), 0);
  const widths = rows[0].map((_, column) => Math.max(...rows.map(row => width(String(row[column] ?? '—')))));
  for (const row of rows) {
    console.log('  ' + row.map((value, column) => {
      const cell = String(value ?? '—');
      return column === row.length - 1 ? cell : cell + ' '.repeat(widths[column] - width(cell) + 2);
    }).join(''));
  }
}

function ownedHost(hosts, target) {
  const matches = Object.values(hosts).filter(host => host.name === target || host.instanceId === target);
  const [host] = matches;
  if (matches.length !== 1 || host.createdBy !== true) {
    refuse('只能删除本工具创建且能在清单中唯一确认的主机。用户自己的主机请在阿里云控制台操作。');
  }
  if (!Array.isArray(host.projects)) refuse('清单里的项目记录无效，请先核对主机上的项目。');
  if (host.projects.length) {
    const names = host.projects.map(project => project?.app ?? project?.name ?? project).join('、');
    refuse(`主机仍有项目（${names}），请先逐个执行 down/rm。`);
  }
  return host;
}

async function describeInstance(ecs, instanceId, remaining) {
  const body = await ecs('DescribeInstances', { instanceIds: JSON.stringify([instanceId]) }, remaining);
  const instances = body?.instances?.instance ?? [];
  const instance = instances.find(item => item.instanceId === instanceId);
  if (!body || (!instance && (instances.length || body.totalCount !== 0))) {
    throw new Error('DescribeInstances 返回了无法确认归属的结果。');
  }
  return instance;
}

async function waitForInstance(describe, matches, seconds) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining < 2) break;
    if (matches(await describe(remaining))) return;
    await delay(Math.min(2000, Math.max(0, deadline - performance.now())));
  }
  throw Object.assign(new Error('等待实例状态超时。'), { code: 'InstanceTimeout' });
}

function makePlan(host, account, instance, release) {
  const plan = {
    mode: 'plan', accountId: account, region: host.region, instanceId: host.instanceId,
    name: instance.instanceName, status: instance.status, action: release ? 'released' : 'stopped',
    impact: release
      ? '停止并释放实例，服务中断。随实例释放的系统盘及数据不可恢复。'
      : '只是关机，服务中断，磁盘和数据保留，仍会计费。',
    estimatedCostChange: release
      ? '释放后该实例及随实例释放的资源停止产生新费用，独立保留的资源仍可能计费。'
      : '按普通停机模式估算，实例和磁盘费用不变，公网流量费按实际用量计。'
  };
  return { ...plan, token: createHash('sha256').update(JSON.stringify(plan)).digest('hex') };
}

function printPlan(plan, json, approved) {
  const stream = approved ? process.stderr : process.stdout;
  const action = plan.action === 'released' ? '释放' : '停止';
  stream.write((json ? JSON.stringify(plan) : [
    `阿里云账号 ${plan.accountId} / ${plan.region}`,
    `${action} ${plan.name}（${plan.instanceId}），当前状态 ${plan.status}`,
    plan.impact, plan.estimatedCostChange,
    ...(approved ? [] : [`确认后加 --approve-plan ${plan.token} 或 --yes 执行。`])
  ].join('\n')) + '\n');
}

async function removeHost(target, flags, progress) {
  const host = ownedHost(await readHosts(), target);
  const credentials = requireCredentials(await loadCredentials());
  const { ecs: client } = createClients(credentials, host.region);
  const ecs = caller(client, ecsPkg, host.region);
  const params = { instanceId: host.instanceId };
  const release = flags.released === true;
  const describe = async remaining => {
    const instance = await describeInstance(ecs, host.instanceId, remaining);
    progress.status = instance ? instance.status || '未知' : '已查无实例';
    return instance;
  };

  progress.step = '确认账号（GetCallerIdentity）';
  const account = await accountId(credentials);
  if (String(account) !== String(host.accountId ?? '')) {
    refuse('当前账号与清单中记录的创建账号不一致，请核对凭据和清单。');
  }
  progress.step = '查询实例（DescribeInstances）';
  const instance = await describe();
  if (!instance?.status || instance.regionId !== host.region) {
    refuse('无法确认实例的区域和状态，请在阿里云控制台核对。');
  }

  const plan = makePlan(host, account, instance, release);
  const approved = flags['approve-plan'] !== undefined ? flags['approve-plan'] === plan.token : flags.yes === true;
  printPlan(plan, flags.json, approved);
  if (!approved) {
    if (flags['approve-plan'] !== undefined) refuse('批准令牌与当前计划不一致，请核对新计划后重试。');
    process.exitCode = 2;
    return;
  }

  progress.step = '锁定本地主机清单';
  try {
    await updateHosts(async hosts => {
      const current = ownedHost(hosts, target);
      if (JSON.stringify(current) !== JSON.stringify(host)) refuse('主机清单已变化，请重新生成计划。');

      progress.step = '重新核对实例（DescribeInstances）';
      const latest = await describe();
      if (!latest || latest.regionId !== host.region || makePlan(host, account, latest, release).token !== plan.token) {
        refuse('实例状态或名称已变化，请重新生成计划。');
      }
      if (release) {
        progress.step = '关闭删除保护（ModifyInstanceAttribute）';
        await ecs('ModifyInstanceAttribute', { ...params, deletionProtection: false });
      }
      if (latest.status !== 'Stopped') {
        if (latest.status !== 'Stopping') {
          progress.step = '请求关机（StopInstance）';
          await ecs('StopInstance', { ...params, forceStop: false, stoppedMode: 'KeepCharging' });
        }
        progress.step = '等待关机（DescribeInstances）';
        await waitForInstance(describe, item => item?.status === 'Stopped', 120);
      }
      if (release) {
        progress.step = '释放实例（DeleteInstance）';
        await ecs('DeleteInstance', { ...params, force: false });
        progress.step = '等待释放（DescribeInstances）';
        await waitForInstance(describe, item => !item, 180);
      }
      progress.step = '更新本地主机清单';
      delete hosts[host.name];
    });
  } catch (error) {
    if (!error.exitCode && progress.step !== '锁定本地主机清单') {
      try {
        await describe();
      } catch {
        progress.status = '无法确认（最后一次查询为 ' + progress.status + '）';
      }
    }
    throw error;
  }

  console.log(flags.json ? JSON.stringify({ instanceId: host.instanceId, action: plan.action, status: progress.status })
    : `实例 ${host.instanceId} 已${release ? '释放' : '停止'}，已移出主机清单。`);
}

export async function run({ flags, positional: [action, target, ...rest] }) {
  const progress = { step: '检查参数和清单', status: '未查询' };
  try {
    const supported = action === 'ls' ? ['json', 'provider']
      : ['json', 'provider', 'yes', 'stopped', 'released', 'approve-plan'];
    if (Object.keys(flags).some(key => !supported.includes(key))) refuse('有不支持的选项。');
    if (action === 'ls') {
      if (target !== undefined) refuse('用法：p7deploy host ls [--json]');
      list(Object.values(await readHosts()), flags.json);
      return;
    }

    if (!target || rest.length || (flags.stopped && flags.released) || flags['approve-plan'] === true) {
      refuse('用法：p7deploy host rm <name|id> [--stopped | --released] [--yes] [--approve-plan <token>] [--json]');
    }
    await removeHost(target, flags, progress);
  } catch (error) {
    const { code, hint } = describeError(error);
    const message = error.exitCode ? error.message : hint || (code === 'EEXIST'
      ? '主机清单已锁定，请核对是否有其他主机操作正在进行。'
      : '操作失败，请核对本地清单或阿里云控制台。');
    const detail = { code, message, ...progress };
    console.error(flags.json ? JSON.stringify({ error: detail })
      : (error.exitCode
        ? message
        : `${progress.step}失败（${code}）。${message} 实例状态：${progress.status}。`));
    process.exitCode = error.exitCode || (progress.step === '更新本地主机清单' ? 4 : 3);
  }
}

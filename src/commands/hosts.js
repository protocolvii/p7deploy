import { homedir } from 'node:os';
import { join } from 'node:path';
import { runScript } from '../ssh.js';
import { approveHostPlan, hostPlanToken } from '../host-plan.js';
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
  if (matches.length !== 1) refuse('本地清单中无法唯一确认这台主机，请先确认归属。');
  if (host.createdBy !== true) refuse('这台主机不是本工具创建的，请在阿里云控制台处理');
  if (!Array.isArray(host.projects)) refuse('清单里的项目记录无效，请先核对主机上的项目。');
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
    const instance = await describe(remaining);
    if (performance.now() >= deadline) break;
    if (matches(instance)) return;
    await delay(Math.min(2000, Math.max(0, deadline - performance.now())));
  }
  throw Object.assign(new Error('等待实例状态超时。'), { code: 'InstanceTimeout' });
}

const remoteCheck = `python3 - <<'PYTHON'
import json
import os
import subprocess

def entries(path, accept):
    try:
        with os.scandir(path) as directory:
            return sorted(item.name for item in directory if accept(item))
    except FileNotFoundError:
        return []

try:
    with open('/srv/.p7deploy/host.json') as source:
        metadata = json.load(source)
    created = isinstance(metadata, dict) and metadata.get('created_by') is True
except FileNotFoundError:
    created = False

try:
    names = subprocess.check_output(['docker', 'ps', '--format', '{{.Names}}'], text=True)
except (FileNotFoundError, subprocess.CalledProcessError):
    # 主机还没初始化 Docker，视为没有运行中的容器。
    names = ''
result = dict(
    createdBy=created,
    containers=sorted(name for name in names.splitlines() if name and name != 'p7-caddy'),
    applications=entries('/srv', lambda item: item.name != '.p7deploy' and item.is_dir()),
    sites=entries('/etc/caddy/sites', lambda item: not item.is_dir(follow_symlinks=False)),
)
print('HOST_CHECK=' + json.dumps(result))
PYTHON`;

const unverifiedServices = '未确认主机上是否有运行中的服务';

async function checkRemote(ip, force, release) {
  let fields;
  try {
    if (ip) {
      fields = await runScript({ host: ip, user: 'root', key: join(homedir(), '.ssh', 'p7deploy_ed25519') }, remoteCheck);
    }
  } catch (error) {
    if (error.remoteCode !== 255) {
      refuse('远端检查失败，无法确认主机上是否还有运行中的服务。请核对 Docker 与主机清单。');
    }
  }
  if (!fields) {
    if (!force) refuse('SSH 无法连接，无法确认主机上是否还有运行中的服务。可用 --force 重新生成计划。');
    return { reachable: false, counts: { containers: null, applications: null, sites: null }, risk: unverifiedServices };
  }

  const result = JSON.parse(fields.get('HOST_CHECK') ?? 'null');
  if (!result) refuse('远端检查没有返回有效结果，无法确认主机上是否还有运行中的服务。');
  const { containers, applications, sites, createdBy } = result;
  const counts = { containers: containers.length, applications: applications.length, sites: sites.length };
  const check = { reachable: true, counts, containers, applications, sites, createdBy };
  if (Object.values(counts).some(count => count > 0)) {
    refuse(remoteLines(check).join('；') + '。请先对每个应用执行 down 或 rm --purge。');
  }
  if (release && createdBy !== true) {
    refuse('远端主机清单缺少有效的 created_by: true，请在阿里云控制台核对并处理。');
  }
  return check;
}

function remoteLines({ counts, containers, applications, sites, risk }) {
  return [
    ...[
      ['运行中的容器', counts.containers, containers],
      ['/srv/ 应用目录', counts.applications, applications],
      ['/etc/caddy/sites/ 站点文件', counts.sites, sites]
    ].map(([label, count, names]) => `${label}：${count ?? '未知'}${names?.length ? '（' + names.map(name => JSON.stringify(name)).join('、') + '）' : ''}`),
    ...(risk ? [risk] : [])
  ];
}

async function deleteInstance(ecs, params) {
  const backoff = [5000, 10000, 15000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await ecs('DeleteInstance', { ...params, force: false });
      return;
    } catch (error) {
      if (!/^IncorrectInstanceStatus(?:$|[.])/.test(error.code) || attempt >= backoff.length) throw error;
      await delay(backoff[attempt]);
    }
  }
}

function makePlan(host, account, instance, release, remote, ip) {
  return {
    mode: 'plan', command: 'host rm', projects: host.projects,
    retainDisks: release ? '按磁盘的随实例释放设置处理' : '保留', accountId: account, region: host.region, instanceId: host.instanceId,
    name: instance.instanceName || host.name, creation: '本工具创建', ip, remote, status: instance.status, action: release ? 'released' : 'stopped',
    impact: release
      ? '停止并释放实例，服务中断。随实例释放的系统盘及数据不可恢复。'
      : '只是关机，服务中断，磁盘和数据保留，仍会计费。',
    estimatedCostChange: release
      ? '释放后该实例及随实例释放的资源停止产生新费用，独立保留的资源仍可能计费。'
      : '按普通停机模式估算，实例和磁盘费用不变，公网流量费按实际用量计。'
  };
}

function planLines(plan) {
  const action = plan.action === 'released' ? '释放' : '停止';
  return [
    `阿里云账号 ${plan.accountId} / ${plan.region}`,
    `${action} ${plan.name}（${plan.instanceId}），当前状态 ${plan.status}`,
    `创建方式：${plan.creation}`,
    ...remoteLines(plan.remote),
    `登记项目：${plan.projects.map(project => project?.app ?? project?.name ?? project).join('、') || '无'}`,
    `磁盘：${plan.retainDisks}`,
    plan.impact, plan.estimatedCostChange,
    ...(plan.projects.length ? ['仍有登记项目，请先逐个执行 down/rm，再重新查看计划。'] : [])
  ];
}

async function removeHost(target, flags, progress) {
  const host = ownedHost(await readHosts(), target);
  const credentials = requireCredentials(await loadCredentials());
  const { ecs: client } = createClients(credentials, host.region);
  const ecs = caller(client, ecsPkg, host.region);
  const params = { instanceId: host.instanceId };
  progress.instanceId = host.instanceId;
  const release = flags.released === true;
  const describe = async remaining => {
    const instance = await describeInstance(ecs, host.instanceId, remaining);
    progress.status = instance ? instance.status || '未知' : '已查无实例';
    return instance;
  };

  progress.step = '确认账号（GetCallerIdentity）';
  const account = await accountId(credentials);
  if (host.accountId && String(account) !== String(host.accountId)) {
    refuse('当前账号与清单中记录的创建账号不一致，请核对凭据和清单。');
  }
  progress.step = '查询实例（DescribeInstances）';
  const instance = await describe();
  if (!instance?.status || instance.regionId !== host.region) {
    refuse('无法确认实例的区域和状态，请在阿里云控制台核对。');
  }

  progress.step = '检查远端服务';
  const ip = instance.publicIpAddress?.ipAddress?.[0] ?? instance.eipAddress?.ipAddress;
  const remote = await checkRemote(ip, flags.force === true, release);
  const plan = makePlan(host, account, instance, release, remote, ip);
  const command = `p7deploy host rm ${host.instanceId} ${release ? '--released' : '--stopped'}${flags.force ? ' --force' : ''}`;
  if (!approveHostPlan(plan, flags, command, planLines(plan))) {
      // 只输出计划：需要用户确认后带令牌重跑。
      process.exitCode = 2;
      return;
    }
  if (host.projects.length) refuse('主机仍有登记项目，请先逐个执行 down/rm，再重新查看计划。');

  progress.step = '锁定本地主机清单';
  try {
    await updateHosts(async hosts => {
      const current = ownedHost(hosts, target);
      if (JSON.stringify(current) !== JSON.stringify(host)) refuse('主机清单已变化，请重新生成计划。');

      progress.step = '重新核对实例（DescribeInstances）';
      const latest = await describe();
      const latestIp = latest?.publicIpAddress?.ipAddress?.[0] ?? latest?.eipAddress?.ipAddress;
      if (!latest || latest.regionId !== host.region ||
          hostPlanToken(makePlan(host, account, latest, release, remote, latestIp)) !== hostPlanToken(plan)) {
        refuse('实例状态、名称或公网 IP 已变化，请重新生成计划。');
      }
      progress.step = '重新检查远端服务';
      const latestRemote = await checkRemote(latestIp, flags.force === true, release);
      if (hostPlanToken(makePlan(host, account, latest, release, latestRemote, latestIp)) !== hostPlanToken(plan)) {
        refuse('远端检查结果已变化，请重新生成计划。');
      }
      if (latest.status !== 'Stopped') {
        if (latest.status !== 'Stopping') {
          progress.step = '请求关机（StopInstance）';
          await ecs('StopInstance', { ...params, forceStop: false, stoppedMode: 'KeepCharging' });
        }
        progress.step = '等待关机（DescribeInstances）';
        await waitForInstance(describe, item => item?.status === 'Stopped', 90);
      }
      if (release) {
        progress.step = '关闭删除保护（ModifyInstanceAttribute）';
        await ecs('ModifyInstanceAttribute', { ...params, deletionProtection: false });
        progress.step = '释放实例（DeleteInstance）';
        await deleteInstance(ecs, params);
        progress.step = '等待释放（DescribeInstances）';
        await waitForInstance(describe, item => !item, 180);
      }
      progress.step = '更新本地主机清单';
      delete hosts[host.name];
    });
  } catch (error) {
    if (!error.exitCode && error.code !== 'InstanceTimeout' && progress.step !== '锁定本地主机清单') {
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
      : ['json', 'provider', 'yes', 'stopped', 'released', 'force', 'approve-plan'];
    if (Object.keys(flags).some(key => !supported.includes(key))) refuse('有不支持的选项。');
    if (action === 'ls') {
      if (target !== undefined) refuse('用法：p7deploy host ls [--json]');
      list(Object.values(await readHosts()), flags.json);
      return;
    }

    if (!target || rest.length || (flags.stopped && flags.released)) {
      refuse('用法：p7deploy host rm <name|id> [--stopped | --released] [--force] [--yes] [--approve-plan <token>] [--json]');
    }
    await removeHost(target, flags, progress);
  } catch (error) {
    const { code, hint } = describeError(error);
    const message = error.exitCode ? error.message : hint || (code === 'InstanceTimeout' ? error.message : code === 'EEXIST'
      ? '主机清单已锁定，请核对是否有其他主机操作正在进行。'
      : '操作失败，请核对本地清单或阿里云控制台。');
    const detail = { code, message, ...progress };
    console.error(flags.json ? JSON.stringify({ error: detail })
      : (error.exitCode
        ? message
        : `${progress.step}失败（${code}）。${message} 实例 ${progress.instanceId ?? '未知'}，当前状态：${progress.status}。`));
    process.exitCode = error.exitCode || (progress.step === '更新本地主机清单' ? 4 : 3);
  }
}

import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadCredentials } from '../credentials.js';
import { revokeDns } from '../dns.js';
import { createClients } from '../providers/aliyun/client.js';
import { local } from '../image.js';
import { runScript } from '../ssh.js';

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const states = { running: '运行中', stopped: '已停止', undeployed: '未部署' };

function fail(message, exitCode = 3) {
  throw Object.assign(new Error(message), { exitCode });
}

function options(command, flags) {
  const { host, app, user = 'root', key = '~/.ssh/p7deploy_ed25519' } = flags;
  if (!(command === 'status' && app === undefined) &&
      (typeof app !== 'string' || !/^[a-z0-9-]{2,40}$/.test(app))) {
    fail('--app 必须为 2–40 个小写字母、数字或连字符。', 2);
  }
  if (typeof host !== 'string' || !isIP(host) || host.includes('%')) fail('--host 必须提供目标机 IP。', 2);
  if (typeof user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) fail('--user 无效。', 2);
  if (typeof key !== 'string' || !key) fail('--key 缺少路径。', 2);
  let domain = null;
  if (command === 'status' && flags.domain !== undefined) {
    domain = typeof flags.domain === 'string' ? flags.domain.toLowerCase().replace(/\.$/, '') : '';
    const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
    if (domain.length > 253 || !new RegExp(`^${label}(?:\\.${label})+$`).test(domain) || isIP(domain)) fail('--domain 无效。', 2);
  }
  return { host, app, user, domain, key: key.startsWith('~/') ? join(homedir(), key.slice(2)) : key };
}

const errors = {
  30: '获取主机锁失败，未执行生命周期变更。',
  31: '读取发布、站点或容器状态失败，未执行生命周期变更。',
  32: '目标状态已变化，未执行变更。请重新获取计划。',
  33: '容器启停失败或未达到预期状态，容器可能已部分变更。',
  34: '停止并移除容器失败，容器可能已部分移除，尚未撤除站点。',
  35: '站点预检失败，请核对站点文件和 current 发布目录。未执行下线变更。',
  36: '站点备份或撤除失败，容器已移除，请核对站点和发布备份。',
  37: 'Caddy 校验失败，站点片段已恢复（如本次撤除了片段），容器已移除，主机档案尚未更新。',
  38: 'Caddy 重载失败，站点片段已恢复（如本次撤除了片段），容器已移除，当前生效配置需核对。',
  39: '恢复 Caddy 站点片段失败，容器已移除，请从发布备份恢复站点。',
  40: '更新主机档案失败，容器已移除，站点撤除步骤已完成。',
  41: '未找到可启动的容器，请先部署应用。',
  42: '发现尚未提交的候选发布，未执行生命周期变更。'
};

function inspection(app) {
  const project = /^[a-z0-9]/.test(app) ? app : `p7_${app}`;
  return `
app=${quote(app)}
project=${quote(project)}
dir="/srv/$app"
meta=/srv/.p7deploy
site="/etc/caddy/sites/$app.caddy"
snapshot() {
  step=31
  release= image= site_hash= backup=
  site_exists=no
  if [ -e "$dir/releases/current" ]; then
    release=$(cat "$dir/releases/current")
    [[ "$release" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]]
    backup="$dir/releases/$release/site.caddy.disabled"
    if [ -f "$dir/releases/$release/image_id" ]; then
      image=$(cat "$dir/releases/$release/image_id")
    fi
  fi
  if [ -e "$site" ] || [ -L "$site" ]; then
    site_exists=yes
    if [ -f "$site" ] && [ ! -L "$site" ]; then site_hash=$(sha256sum < "$site"); fi
  fi
  ids=$(docker ps -aq --filter "label=com.docker.compose.project=$project" | sort)
  standalone=no
  if [ -z "$ids" ]; then
    ids=$(docker ps -aq --filter "name=^/$app$")
    if [ -n "$ids" ]; then standalone=yes; fi
  fi
  containers=
  running=no
  active=no
  if [ -n "$ids" ]; then
    containers=$(docker inspect --type container -f '{{.Id}} {{.Name}} {{.State.Status}} {{.Image}}' $ids)
    if awk '$3 == "running" { found=1 } END { exit !found }' <<< "$containers"; then running=yes; fi
    if awk '$3 ~ /^(running|paused|restarting)$/ { found=1 } END { exit !found }' <<< "$containers"; then active=yes; fi
  fi
  snapshot_id=$(printf '%s\\n' "$release" "$image" "$site_exists" "$site_hash" "$containers" | sha256sum)
}
report() {
  printf 'RELEASE=%s\\nIMAGE=%s\\nSITE=%s\\nSNAPSHOT=%s\\nRUNNING=%s\\nACTIVE=%s\\n' \\
    "$release" "$image" "$site_exists" "$snapshot_id" "$running" "$active"
  local index=0 row
  while IFS= read -r row; do
    if [ -n "$row" ]; then printf 'CONTAINER_%s=%s\\n' "$index" "$row"; fi
    index=$((index+1))
  done <<< "$containers"
}
`;
}

const down = `
step=35
if [ "$site_exists" = yes ]; then
  [ -n "$backup" ] && [ -d "${'\$'}{backup%/*}" ] && [ -f "$site" ] && [ ! -L "$site" ] || exit 35
fi
step=34
if [ "${'\$'}{#compose[@]}" -gt 0 ]; then
  "${'\$'}{compose[@]}" down --remove-orphans
elif [ -n "$ids" ]; then
  if [ "$active" = yes ]; then docker stop $ids; fi
  docker rm $ids
fi
project_remaining=$(docker ps -aq --filter "label=com.docker.compose.project=$project")
name_remaining=$(docker ps -aq --filter "name=^/$app$")
[ -z "$project_remaining$name_remaining" ] || exit 34
step=36
removed=no
if [ "$site_exists" = yes ]; then
  tmp=$(mktemp "${'\$'}{backup%/*}/.disabled.XXXXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  cp -p -- "$site" "$tmp"
  mv -fT -- "$tmp" "$backup"
  rm -- "$site"
  removed=yes
fi
restore_site() {
  if [ "$removed" = yes ]; then
    tmp=$(mktemp "/etc/caddy/sites/.restore.XXXXXXXX") || exit 39
    cp -p -- "$backup" "$tmp" && mv -fT -- "$tmp" "$site" || exit 39
  fi
}
# 中断后片段可能已撤除，发布备份用于重试校验和重载。
if [ -n "$backup" ] && [ -f "$backup" ]; then
  if ! docker exec p7-caddy caddy validate --config /etc/caddy/Caddyfile; then
    restore_site
    exit 37
  fi
  if ! docker exec p7-caddy caddy reload --config /etc/caddy/Caddyfile; then
    restore_site
    exit 38
  fi
fi
step=40
python3 - "$meta/host.json" "$app" "$dir" <<'PY'
import datetime
import json
import os
import sys
import tempfile
import uuid

path, app, directory = sys.argv[1:]
try:
    with open(path) as source:
        host = json.load(source)
except FileNotFoundError:
    host = dict(marker="p7deploy", host_uid=uuid.uuid4().hex, created_by=False,
                cloud={}, created_at=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                docker={}, caddy=dict(mode="container", container="p7-caddy", network="p7net"),
                projects=[])

if host.get("marker") != "p7deploy":
    raise ValueError("host marker")
projects = host.setdefault("projects", [])
matches = [project for project in projects if project["app"] == app]
if not matches:
    projects.append(dict(app=app, dir=directory, domain=None, deployed=False))
elif all(project.get("deployed") is False for project in matches):
    sys.exit(0)
else:
    for project in matches:
        project["deployed"] = False

fd, temporary = tempfile.mkstemp(dir=os.path.dirname(path))
try:
    with os.fdopen(fd, "w") as output:
        json.dump(host, output, ensure_ascii=False, indent=2)
        output.write("\\n")
    os.replace(temporary, path)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY
`;

function mutation(command, snapshot) {
  return `
step=30
mkdir -p "$meta"
exec 9>>"$meta/lock"
flock -x 9
[ ! -e "$dir/releases/candidate" ] || exit 42
snapshot
[ "$snapshot_id" = ${quote(snapshot)} ] || exit 32
compose=()
step=${command === 'down' ? 34 : 33}
if [ "$standalone" = no ] && [ -f "$dir/docker-compose.yml" ]; then
  if docker compose version >/dev/null 2>&1; then compose=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then compose=(docker-compose); fi
  if [ "${'\$'}{#compose[@]}" -gt 0 ]; then
    compose+=(-p "$project" -f "$dir/docker-compose.yml")
  fi
fi
${command === 'down' ? down : `
if [ -z "$ids" ] && [ "${command}" = start ]; then exit 41; fi
if [ "${'\$'}{#compose[@]}" -gt 0 ]; then
  "${'\$'}{compose[@]}" ${command}
else
  docker ${command} $ids
fi
step=33
after=$(docker inspect --type container -f '{{.State.Status}}' $ids)
${command === 'start' ? "! awk '$0 != \"running\" { bad=1 } END { exit !bad }' <<< \"$after\" || exit 33"
    : "! awk '/^(running|paused|restarting)$/ { bad=1 } END { exit !bad }' <<< \"$after\" || exit 33"}
`}
printf 'DONE=yes\\n'
`;
}

const hostInspection = String.raw`
python3 - <<'PY'
import json
import re
import shutil
import subprocess
from pathlib import Path

def probe(*args):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=5)
        return result.stdout.strip() if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None

def read(path):
    try:
        return path.read_text().strip()
    except (OSError, UnicodeError):
        return ''

docker = dict(installed=shutil.which('docker') is not None, version=None, available=False)
caddy = dict(running=None)
ports = {}
containers = []
if docker['installed']:
    docker['version'] = probe('docker', '--version')
    rows = probe('docker', 'ps', '-a', '--format', '{{json .}}')
    if rows is not None:
        docker['available'] = True
        containers = [json.loads(row) for row in rows.splitlines()]
        caddy['running'] = any(row['Names'] == 'p7-caddy' and row['State'] == 'running'
                               for row in containers)

for port in (80, 443):
    ports[port] = {}
    for protocol, option in (('tcp', '-ltnH'), ('udp', '-lunH')):
        listeners = probe('ss', option, 'sport', '=', ':' + str(port))
        published = any(
            row['State'] in ('running', 'restarting', 'paused') and
            re.search(r':' + str(port) + r'->\d+/' + protocol + r'(?:,|$)', row['Ports'])
            for row in containers
        )
        ports[port][protocol] = True if published else (None if listeners is None else bool(listeners))

apps = []
for directory in sorted(Path('/srv').glob('*')):
    app = directory.name
    if not re.fullmatch(r'[a-z0-9-]{2,40}', app) or not (directory / 'owner.json').is_file():
        continue
    releases = directory / 'releases'
    release = read(releases / 'current')
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]*', release):
        release = None
    deploying = (releases / 'candidate').is_file()
    if not release and not deploying:
        continue
    domain = None
    if release:
        site = read(releases / release / 'site.caddy').splitlines()
        if len(site) > 1:
            match = re.fullmatch(r'([a-z0-9-]+(?:\.[a-z0-9-]+)+) \{', site[1])
            if match:
                domain = match[1]
    project = app if app[0].isalnum() else 'p7_' + app
    matches = [row for row in containers
               if 'com.docker.compose.project=' + project in row['Labels'].split(',')]
    if not matches:
        matches = [row for row in containers if row['Names'] == app]
    apps.append(dict(app=app, release=release, domain=domain, deploying=deploying,
                     containers=([dict(name=row['Names'], state=row['State']) for row in matches]
                                 if docker['available'] else None)))

print('HOST_STATUS=' + json.dumps(dict(docker=docker, caddy=caddy, ports=ports, apps=apps)))
PY
`;

async function hostStatus(flags) {
  const result = {
    host: typeof flags.host === 'string' ? flags.host : null, ssh: { reachable: null },
    docker: { installed: null, version: null, available: null }, caddy: { running: null },
    ports: { 80: { tcp: null, udp: null }, 443: { tcp: null, udp: null } }, apps: [],
    state: null, message: null
  };
  try {
    const target = options('status', flags);
    const fields = await runScript(target, hostInspection, 45_000).catch(error => {
      if (error.remoteCode === 255) {
        if (error.hostKeyChanged) result.ssh.keyChanged = true;
        return null;
      }
      result.ssh.reachable = typeof error.remoteCode === 'number' ? true : null;
      fail('无法读取主机状态。');
    });
    result.ssh.reachable = fields !== null;
    if (fields) {
      const snapshot = fields.get('HOST_STATUS');
      if (!snapshot) fail('未收到主机状态。');
      Object.assign(result, JSON.parse(snapshot));
    }
    const { ssh, docker, caddy, apps } = result;
    [result.state, result.message] = !ssh.reachable
      ? ['ssh_unreachable', ssh.keyChanged
        ? `SSH 不可达：主机指纹与本地记录不一致（公网 IP 可能被回收再分配），运行 ssh-keygen -R ${result.host} 后重试`
        : 'SSH 不可达']
      : !docker.installed ? ['docker_missing', 'Docker 未安装']
      : !docker.available ? ['docker_unavailable', 'Docker 已安装，服务暂不可用']
      : !caddy.running ? ['caddy_not_running', 'Docker 已装但 Caddy 未运行']
      : apps.some(app => app.deploying) ? ['deploying', '有待提交的部署']
      : apps.length ? ['ready', '已就绪'] : ['ready', '已就绪，无应用'];
  } catch (error) {
    process.exitCode = error.exitCode || 3;
    result.error = { message: error.message };
  }
  if (flags.json) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (result.error) {
    process.stderr.write(result.error.message + '\n');
  } else {
    const describe = (value, yes, no) => value === null ? '未知' : value ? yes : no;
    const lines = [
      `主机 ${result.host}　SSH ${describe(result.ssh.reachable, '可达', '不可达')}`,
      `Docker ${result.docker.version ?? describe(result.docker.installed, '版本未知', '未安装')}`,
      `p7-caddy ${describe(result.caddy.running, '运行中', '未运行')}`,
      ...Object.entries(result.ports).map(([port, { tcp, udp }]) =>
        `${port} TCP ${describe(tcp, '占用', '空闲')}　UDP ${describe(udp, '占用', '空闲')}`),
      ...result.apps.map(({ app, release, domain, containers, deploying }) => {
        const states = containers?.map(({ name, state }) => `${name} (${state})`).join('、');
        return `${app}　版本 ${release ?? '无'}　域名 ${domain ?? '无'}　容器 ${states || (containers ? '无' : '未知')}${deploying ? '　待提交' : ''}`;
      }),
      result.message
    ];
    process.stdout.write(lines.join('\n') + '\n');
  }
}

export async function run({ flags, head: command }) {
  if (command === 'status' && flags.app === undefined) return hostStatus(flags);
  const result = {
    host: typeof flags.host === 'string' ? flags.host : null,
    app: typeof flags.app === 'string' ? flags.app : null,
    release: null, imageId: null, container: { name: null, state: null, image: null },
    site: { exists: null }, domain: { code: null }, state: null, warnings: []
  };
  let message;
  try {
    const target = options(command, flags);
    const remote = async (script, writing = false) => {
      try {
        return await runScript(target, `set -E\nstep=31\ntrap 'exit "$step"' ERR\n${inspection(target.app)}${script}`);
      } catch (error) {
        const detail = errors[error.remoteCode];
        fail(detail ?? (writing ? 'SSH 写入阶段中断，远端状态未确认，请先运行 status。'
          : 'SSH 状态读取失败，未执行生命周期变更。'), error.remoteCode === 39 ? 4
          : [32, 35, 41, 42].includes(error.remoteCode) ? 2 : 3);
      }
    };
    const fields = await remote('snapshot\nreport');
    const snapshot = fields.get('SNAPSHOT');
    if (!snapshot || !fields.has('SITE') || !fields.has('ACTIVE')) fail('远端状态输出不完整，未执行生命周期变更。');
    const containers = [...fields].filter(([key]) => key.startsWith('CONTAINER_')).map(([, row]) => {
      const [id, name, state, image] = row.split(' ');
      return { id, name: name.replace(/^\//, ''), state, image };
    });
    const active = fields.get('ACTIVE') === 'yes';
    const site = fields.get('SITE') === 'yes';

    if (command === 'status') {
      result.release = fields.get('RELEASE') || null;
      result.imageId = fields.get('IMAGE') || null;
      result.site.exists = site;
      const container = containers.find(item => item.state === 'running') ?? containers[0];
      if (container) {
        const { name, state, image } = container;
        result.container = { name, state: ['running', 'exited'].includes(state) ? state : 'stopped', image };
        if (result.imageId && image !== result.imageId) result.warnings.push('容器镜像 ID 与当前发布记录不一致。');
      }
      if (containers.length > 1) result.warnings.push('项目存在多个容器，状态详情优先显示运行中的容器。');
      result.state = fields.get('RUNNING') === 'yes' ? 'running' : containers.length ? 'stopped' : 'undeployed';
      if (target.domain) {
        const code = await local('curl', ['-q', '--noproxy', '*', '-sI', '-m', '10', '-o', '/dev/null',
          '-w', '%{http_code}', `https://${target.domain}/`]).catch(() => null);
        if (/^[1-5]\d\d$/.test(code ?? '')) result.domain.code = code;
        else result.warnings.push('HTTPS 探测失败，未取得状态码。');
      }
      message = [
        `发布 ${result.release ?? '无'}　镜像 ${result.imageId ?? '无'}`,
        `容器 ${result.container.name ?? '无'}　${result.container.state ?? '无'}　镜像 ${result.container.image ?? '无'}`,
        `站点 /etc/caddy/sites/${target.app}.caddy ${site ? '存在' : '不存在'}`,
        ...(target.domain ? [`HTTPS ${target.domain} ${result.domain.code ?? '无状态码'}`] : []),
        states[result.state]
      ].join('\n');
    } else {
      if ((command === 'stop' && active) || (command === 'down' && (containers.length || site))) {
        const plan = {
          command, account: target.user, host: target.host,
          resources: { app: target.app, containers: containers.map(({ id, name }) => ({ id, name })),
            site: site ? `/etc/caddy/sites/${target.app}.caddy` : null },
          impact: command === 'down' ? '移除容器、撤除站点并保留数据与发布记录。' : '停止容器，应用服务将中断。',
          estimatedCost: '不创建付费资源，现有资源继续按原方式计费。'
        };
        const token = createHash('sha256').update(JSON.stringify([plan, snapshot])).digest('hex');
        if (flags['approve-plan'] !== token) {
          result.plan = { ...plan, token };
          if (!flags.json) process.stderr.write(JSON.stringify(result.plan, null, 2) + '\n');
          fail(`请核对停服计划后使用 --approve-plan ${token} 执行。`, 2);
        }
      }
      const already = (command === 'stop' && !active) ||
        (command === 'start' && containers.length > 0 && containers.every(item => item.state === 'running'));
      if (!already) {
        const outcome = await remote(mutation(command, snapshot), true);
        if (outcome.get('DONE') !== 'yes') fail('未收到远端完成标记，请先运行 status 核对当前状态。');
      }
      message = { stop: '已停止', start: '已启动',
        down: `已下线，数据和发布记录保留；data 在 /srv/${target.app}/data` }[command];
      if (already) message += '（无需操作）';
      result.state = { stop: 'stopped', start: 'running', down: 'undeployed' }[command];
      result.message = message;
      if (command === 'down') {
        try {
          const credentials = await loadCredentials();
          if (!credentials) {
            result.warnings.push('没有阿里云凭据，未撤销解析记录。');
          } else {
            const revoked = await revokeDns(target, target.app, createClients(credentials, 'cn-shanghai').dns);
            if (revoked.removed) {
              result.message += `；已撤销解析 ${revoked.domain || ''}`.trimEnd();
              message = result.message;
            } else if (revoked.reason) {
              result.warnings.push(`解析未撤销：${revoked.reason}`);
            }
          }
        } catch (error) {
          result.warnings.push(`解析未撤销：${error.code || error.message}`);
        }
      }
    }
  } catch (error) {
    process.exitCode = error.exitCode || 3;
    result.error = { message: error.message };
    if (!flags.json) process.stderr.write(error.message + '\n');
  }
  if (flags.json) process.stdout.write(JSON.stringify(result) + '\n');
  else if (message) {
    for (const warning of result.warnings) process.stderr.write(`警告：${warning}\n`);
    process.stdout.write(message + '\n');
  }
}

// 实现说明
// status 用 docker ps、docker inspect 和发布文件读取状态；域名从本地 curl 探测。
// stop/start 用 Compose 或容器 ID 启停，状态已经满足时直接返回，执行后检查容器状态。
// down 用 Compose down 或 docker rm 移除容器，备份站点后撤除，容器内校验并重载 Caddy。
// 站点失败时恢复片段；中断后可凭备份重试重载。主机档案由 Python 原子替换，重复标记直接跳过。
// 变更使用 flock，锁内重查快照；停服计划绑定 SSH 用户、目标、容器、站点和快照。
// 真机核对 Compose 回退、容器标签、Caddy 挂载和重载、HTTPS 证书及 host.json 写权限。

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { transferImage } from '../image.js';
import { runScript } from '../ssh.js';

const MIN_DISK_KB = 4194304;
const PLATFORM = 'linux/amd64';
const CADDY_TAG = 'caddy:2-alpine';
const CADDY_DIGEST = 'sha256:fc9cbc100585871d18d4e451cca7021785c90a7006087427ae5ceb3e4efe6424';
const CADDY_REF = `docker.io/library/caddy@${CADDY_DIGEST}`;
const CADDY_TRANSFER_TAG = `caddy:p7-${CADDY_DIGEST.slice(7)}`;
const IMAGE_FORMAT = '{{.Id}} {{json .RepoDigests}}';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
// 直连不通时的镜像站候选。2026 年实测仍可用；探测看 200/401/302，000 视为不可用。
const MIRRORS = [
  'https://docker.1panel.live',
  'https://docker.m.daocloud.io',
  'https://docker.1ms.run',
  'https://mirror.iscas.ac.cn'
];

const CHECK = `
. /etc/os-release
disk=$(df -Pk / | awk 'NR == 2 {print $4}')
memory=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)
sync=$(timedatectl show -p NTPSynchronized --value 2>/dev/null) || sync=unknown
registry=no
if curl -sI --max-time 5 https://registry-1.docker.io/v2/ >/dev/null; then registry=yes; fi
printf 'OS_ID=%s\\nOS_VERSION_ID=%s\\nOS_NAME=%s\\nDISK_FREE_KB=%s\\nMEMORY_KB=%s\\nTIME_SYNC=%s\\nREGISTRY=%s\\n' \
  "\${ID:-}" "\${VERSION_ID:-}" "\${PRETTY_NAME:-}" "$disk" "$memory" "$sync" "$registry"
printf 'ARCH=%s\\n' "$(uname -m)"
`;

const PORTS = `
listeners=$(ss -H -lntp '( sport = :80 or sport = :443 )')
owned=
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  containers=$(docker ps --format '{{.Names}}')
  for container in $containers; do
    bindings=$(docker port "$container" | awk '$1 ~ /\\/tcp$/ && $NF ~ /:(80|443)$/ {n=split($NF, a, ":"); print a[n]}')
    if [ "$container" = p7-caddy ]; then
      owned=$bindings
    elif [ -n "$bindings" ]; then
      exit 20
    fi
  done
fi
while read -r state recv send local peer process; do
  [ -n "$state" ] || continue
  case "$process" in
    'users:(("docker-proxy",pid='*) ;;
    *) exit 20 ;;
  esac
  # 只比端口：ss 与 docker port 对通配地址的写法不同（*:80、[::]:80、0.0.0.0:80）。
  port=\${local##*:}
  if ! printf '%s\\n' "$owned" | grep -Fxq -- "$port"; then exit 20; fi
done <<< "$listeners"
if [ -n "$owned" ]; then printf 'PORTS=reused\\n'; else printf 'PORTS=free\\n'; fi
`;

const DOCKER = `
if ! command -v docker >/dev/null; then
  printf 'DOCKER_STATE=missing\\n'
elif version=$(docker info --format '{{.ServerVersion}}' 2>/dev/null); then
  printf 'DOCKER_STATE=ready\\nDOCKER_VERSION=%s\\n' "$version"
else
  printf 'DOCKER_STATE=unavailable\\n'
fi
`;

function mirrorOptions(value) {
  if (value === undefined) value = null;
  else if (typeof value === 'string') value = value.replace(/^prefix:/, '').replace(/\/+$/, '');
  if (value !== null && (typeof value !== 'string' ||
      !/^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(?:\/[a-zA-Z0-9._/-]+)?$/.test(value))) {
    fail('--mirror 无效。', '请提供镜像站 URL。');
  }
  return [...new Set([value, ...MIRRORS].filter(Boolean))].map(url => ({
    url, ref: `${url.replace(/^https?:\/\//, '')}/library/caddy@${CADDY_DIGEST}`
  }));
}

const cachedCaddy = `
for ref in ${quote(CADDY_REF)} ${quote(CADDY_TRANSFER_TAG)} ${quote(CADDY_TAG)}; do
  if digests=$(docker image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" 2>/dev/null) &&
     grep -q ${quote('@' + CADDY_DIGEST + '$')} <<< "$digests"; then
    printf 'IMAGE_REF=%s\\n' "$ref"
    exit 0
  fi
done`;

function pullScript(mirrors) {
  return `${cachedCaddy}
if docker pull --platform ${PLATFORM} ${CADDY_REF} >/dev/null 2>&1; then
  printf 'IMAGE_REF=%s\\n' ${CADDY_REF}
  exit 0
fi
${mirrors.map(({ url, ref }) => `
code=$(curl -q -s -o /dev/null -m 8 -w '%{http_code}' ${quote(url + '/v2/')} || true)
if [[ "$code" =~ ^(200|401|302)$ ]] && docker pull --platform ${PLATFORM} ${quote(ref)} >/dev/null 2>&1; then
  printf 'IMAGE_REF=%s\\n' ${quote(ref)}
  exit 0
fi`).join('\n')}
`;
}

function verifyImage(actual, localId) {
  const [id, digests] = (actual ?? '').trim().split(/\s+/, 2);
  const refs = digests ? JSON.parse(digests) : null;
  if ((localId && id === localId) || refs?.some(ref => ref.endsWith('@' + CADDY_DIGEST))) return id;
  const expected = localId ? `${localId}（本机 .Id）或 ${CADDY_DIGEST}（digest）` : CADDY_DIGEST;
  fail(`镜像来源校验失败，期望 ${expected}，实际 ID 和 RepoDigests 为 ${actual || '无'}。`, undefined, 3);
}

function runLocal(command, args, timeout = 600_000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(new Error(`${command} 执行失败`), {
          detail: String(stderr || error.message).slice(0, 500)
        }));
        return;
      }
      resolve(stdout);
    });
  });
}

async function fetchImageLocally(mirrors, progress) {
  for (const ref of [CADDY_REF, ...mirrors.map(mirror => mirror.ref)]) {
    try {
      progress(`本机拉取 ${ref}`);
      await runLocal('docker', ['pull', '--platform', PLATFORM, ref], 240_000);
    } catch {
      continue;
    }
    const actual = await runLocal('docker', ['image', 'inspect', '-f', IMAGE_FORMAT, ref]).catch(() => '');
    const id = verifyImage(actual);
    await runLocal('docker', ['tag', id, CADDY_TRANSFER_TAG]);
    return id;
  }
  fail('目标机和本机都没能拉到镜像。', '请用 --mirror <可用的镜像站> 重试，或配置本机 Docker 的代理后重试。', 3);
}

function fail(message, hint, exitCode = 2) {
  throw Object.assign(new Error(message), { hint, exitCode });
}

function options(flags) {
  const { host, user = 'root', key = '~/.ssh/p7deploy_ed25519' } = flags;
  if (typeof host !== 'string' || !isIP(host) || host.includes('%')) {
    fail('--host 必须提供目标机公网 IP。', '用法：p7deploy bootstrap --host <IP>');
  }
  if (typeof user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) {
    fail('--user 无效。', '请提供目标机的 SSH 用户名。');
  }
  if (typeof key !== 'string' || !key) fail('--key 缺少路径。', '请提供本地私钥文件路径。');
  return { host, user, key: key.startsWith('~/') ? join(homedir(), key.slice(2)) : key };
}

function caller(target) {
  return async (stage, script, timeout) => {
    try {
      return await runScript(target, script, timeout);
    } catch (error) {
      if (stage === '端口检查' && error.remoteCode === 20) {
        fail('目标机 80 或 443 已被其他服务占用。', '请自行处理占用端口的服务，或换一台主机。');
      }
      const hint = error.hostKeyChanged
        ? `目标机的 SSH 指纹与本地记录不一致（公网 IP 常被回收再分配）。先运行 ssh-keygen -R ${target.host}，再重试。`
        : error.remoteCode === 255
          ? '请核对 SSH 登录用户、密钥、主机指纹和 TCP 22 连通性。'
          : '请检查目标机权限和对应服务的状态后重试。';
      fail(`${stage}${error.timedOut ? '超时' : '失败'}。`, hint, 3);
    }
  };
}

export function bootstrapResources({ dockerMissing = true, setup = new Map(), state = 'missing', cachedRef = null } = {}) {
  const resources = dockerMissing ? ['docker.io', 'docker-compose-v2', 'docker.service'] : [];
  if (!setup.has('NETWORK')) resources.push('新建网络 p7net');
  if (!setup.has('SITES')) resources.push('/etc/caddy/sites');
  if (!setup.has('DATA')) resources.push('/var/lib/caddy');
  if (!setup.has('CONFIG')) resources.push('/etc/caddy/Caddyfile');
  if (state === 'missing') {
    if (!cachedRef) resources.push('拉取 Caddy 镜像 ' + CADDY_REF);
    resources.push('创建 p7-caddy');
  }
  if (state === 'false') resources.push('启动 p7-caddy');
  return resources;
}

function approve(target, flags, result, resources, snapshot) {
  if (!resources.length) return;
  const plan = {
    command: 'bootstrap',
    account: target.user,
    host: target.host,
    resources,
    snapshot,
    impact: '安装软件包可能重启受影响的服务，网络和容器按资源清单创建或启动。',
    estimatedCost: '无新增云资源或软件许可费用。下载和镜像传输可能产生流量费用，按现有主机计费方式计算。'
  };
  const token = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  if (flags['approve-plan'] === token) return;
  const command = ['p7deploy', 'bootstrap', '--host', target.host, '--user', target.user,
    '--key', quote(target.key), ...(flags.mirror ? ['--mirror', quote(flags.mirror)] : []),
    ...(flags.json ? ['--json'] : []), '--approve-plan', token].join(' ');
  result.plan = { ...plan, token, approveCommand: command };
  if (!flags.json) {
    process.stderr.write('将变更：' + resources.join('；') + '\n');
    process.stderr.write('影响：' + plan.impact + '\n');
  }
  fail('请核对当前计划后执行：' + command);
}

export async function run({ flags, approvedResources }) {
  const json = Boolean(flags.json);
  const result = {
    host: typeof flags.host === 'string' ? flags.host : null,
    os: null,
    diskFreeGb: null,
    warnings: [],
    docker: { reused: false, installed: false, version: null },
    network: { reused: false, created: false },
    caddy: { reused: false, created: false, version: null },
    ready: false
  };
  const progress = message => {
    if (!json || approvedResources) process.stderr.write(message + '\n');
  };
  const warn = message => {
    result.warnings.push(message);
    progress('警告：' + message);
  };

  try {
    const target = options(flags);
    const mirrors = mirrorOptions(flags.mirror);
    const remote = caller(target);
    progress(`目标 ${target.host}（${target.user}）`);
    const checks = await remote('主机检查', CHECK);
    const os = checks.get('OS_NAME') || [checks.get('OS_ID'), checks.get('OS_VERSION_ID')].join(' ').trim();
    const disk = Number(checks.get('DISK_FREE_KB'));
    result.os = os || null;
    result.diskFreeGb = Number.isFinite(disk) ? disk / MIN_DISK_KB : null;
    if (checks.get('OS_ID') !== 'ubuntu' || !/^24\.\d+$/.test(checks.get('OS_VERSION_ID'))) {
      fail('目标机必须运行 Ubuntu 24.x。', '请换用 Ubuntu 24.04 主机。');
    }
    if (checks.get('ARCH') !== 'x86_64') fail('目标机必须是 linux/amd64。', '请换用 x86_64 主机。');
    if (!(disk > MIN_DISK_KB)) fail('根分区可用空间必须大于 4 GiB。', '请释放空间或扩容后重试。');
    progress(`${os}，磁盘可用 ${result.diskFreeGb.toFixed(1)}G`);
    if (checks.get('TIME_SYNC') !== 'yes') warn('时间同步未确认，请检查目标机的 NTP 状态。');
    if (checks.get('REGISTRY') !== 'yes') warn('目标机无法探测 Docker Hub，请检查出网连通性。');

    const ports = await remote('端口检查', PORTS);
    progress(ports.get('PORTS') === 'reused' ? '端口 80/443 由 p7-caddy 使用' : '端口 80/443 未占用');

    let docker = await remote('Docker 检查', DOCKER);
    const dockerMissing = docker.get('DOCKER_STATE') === 'missing';
    if (!dockerMissing && !docker.get('DOCKER_VERSION')) {
      fail('Docker 已安装但服务不可用。', '请检查 Docker 服务及 SSH 用户的 Docker 权限。');
    }
    const caddy = dockerMissing ? new Map([['CADDY', 'missing']]) : await remote('Caddy 检查', `
if running=$(docker container inspect -f '{{.State.Running}}' p7-caddy 2>/dev/null); then
  mounts=$(docker container inspect -f '{{range .Mounts}}{{println .Source .Destination}}{{end}}' p7-caddy)
  if ! grep -Fxq '/etc/caddy /etc/caddy' <<< "$mounts" ||
     ! grep -Fxq '/var/lib/caddy /data' <<< "$mounts"; then
    printf 'CADDY=incompatible\\n'
  else
    printf 'CADDY=%s\\n' "$running"
  fi
else
  printf 'CADDY=missing\\n'
fi
`);
    const state = caddy.get('CADDY');
    if (!['true', 'false', 'missing', 'incompatible'].includes(state)) {
      fail('未能确认 Caddy 状态。', '请检查目标机 Docker 容器后重试。', 3);
    }
    if (state === 'incompatible') {
      fail('现有 p7-caddy 的挂载与部署要求不一致。', '请自行检查并处理同名容器后重试。');
    }
    const setup = await remote('初始化状态检查', `
if [ -d /etc/caddy/sites ]; then printf 'SITES=yes\\n'; fi
if [ -d /var/lib/caddy ]; then printf 'DATA=yes\\n'; fi
if [ -e /etc/caddy/Caddyfile ] || [ -L /etc/caddy/Caddyfile ]; then printf 'CONFIG=yes\\n'; fi
${dockerMissing ? '' : `if docker network inspect p7net >/dev/null 2>&1; then printf 'NETWORK=yes\\n'; fi`}
`);
    const cachedRef = state === 'missing' && !dockerMissing
      ? (await remote('Caddy 镜像缓存检查', cachedCaddy)).get('IMAGE_REF') ?? null : null;
    const resources = bootstrapResources({ dockerMissing, setup, state, cachedRef });
    if (approvedResources) {
      if (resources.some(resource => !approvedResources.includes(resource))) {
        fail('初始化预检发现计划外变更。', '请单独运行 bootstrap 查看当前计划。');
      }
    } else {
      approve(target, flags, result, resources, {
        docker: docker.get('DOCKER_STATE'), version: docker.get('DOCKER_VERSION') ?? null,
        caddy: state, cachedRef, ports: ports.get('PORTS'), key: target.key, mirrors: mirrors.map(({ url }) => url)
      });
    }

    if (dockerMissing) {
      progress('正在安装 Docker');
      docker = await remote('Docker 安装', `
apt-get update
DEBIAN_FRONTEND=noninteractive apt-get install -y docker.io docker-compose-v2
systemctl enable --now docker
` + DOCKER, 600_000);
      result.docker.installed = true;
      await remote('端口检查', PORTS);
    } else {
      result.docker.reused = true;
    }
    const dockerVersion = docker.get('DOCKER_VERSION');
    if (!dockerVersion) fail('Docker 已安装但服务不可用。', '请检查 Docker 服务及 SSH 用户的 Docker 权限。');
    result.docker.version = dockerVersion;
    progress(`docker ${result.docker.reused ? '复用' : '安装'} ${dockerVersion}`);

    const network = setup.has('NETWORK') ? new Map([['NETWORK', 'reused']]) : await remote('网络初始化', `
if docker network inspect p7net >/dev/null 2>&1; then
  printf 'NETWORK=reused\\n'
else
  docker network create --driver bridge p7net >/dev/null
  printf 'NETWORK=created\\n'
fi
docker network inspect p7net >/dev/null
`);
    if (!['reused', 'created'].includes(network.get('NETWORK'))) {
      fail('未能确认 p7net 状态。', '请检查目标机 Docker 网络后重试。', 3);
    }
    const reusedNetwork = network.get('NETWORK') === 'reused';
    result.network = { reused: reusedNetwork, created: !reusedNetwork };
    progress(`网络 ${reusedNetwork ? '复用' : '新建'} p7net`);

    if (!['SITES', 'DATA', 'CONFIG'].every(field => setup.has(field))) await remote('Caddy 目录初始化', `
mkdir -p /etc/caddy/sites /var/lib/caddy
if [ ! -e /etc/caddy/Caddyfile ] && [ ! -L /etc/caddy/Caddyfile ]; then
  (set -o noclobber; printf 'import sites/*.caddy\\n' > /etc/caddy/Caddyfile)
fi
`);
    if (state === 'true' || state === 'false') {
      if (state === 'false') await remote('Caddy 启动', 'docker start p7-caddy >/dev/null');
      result.caddy.reused = true;
      result.caddy.unverified = true;
      const message = '复用现有 p7-caddy，镜像来源未校验。';
      result.warnings.push(message);
      process.stderr.write(message + '\n');
    } else {
      if (!cachedRef) progress('正在拉取 Caddy 镜像');
      let ref = cachedRef ?? (await remote('Caddy 镜像准备', pullScript(mirrors), 900_000)).get('IMAGE_REF');
      let localId;
      if (!ref) {
        progress('目标机拉取失败，改用本机拉取后传输');
        localId = await fetchImageLocally(mirrors, progress);
        await transferImage(CADDY_TRANSFER_TAG, target);
        result.caddy.transferred = true;
        ref = CADDY_TRANSFER_TAG;
      }
      const inspected = await remote('Caddy 镜像检查', `
actual=$(docker image inspect -f ${quote(IMAGE_FORMAT)} ${quote(ref)} 2>/dev/null || true)
printf 'ACTUAL=%s\\n' "$actual"
`);
      const id = verifyImage(inspected.get('ACTUAL'), localId);
      await remote('Caddy 创建', `
docker tag ${quote(id)} ${CADDY_TRANSFER_TAG}
[ "$(docker image inspect -f '{{.Id}}' ${CADDY_TRANSFER_TAG})" = ${quote(id)} ]
docker run -d --pull=never --platform ${PLATFORM} --name p7-caddy --restart unless-stopped \\
  --network p7net -p 80:80 -p 443:443 -p 443:443/udp \\
  -v /etc/caddy:/etc/caddy -v /var/lib/caddy:/data ${CADDY_TRANSFER_TAG} >/dev/null
`);
      result.caddy.created = true;
    }
    progress(`caddy ${result.caddy.reused ? '复用' : '新建'} p7-caddy`);

    const ready = await remote('就绪检查', `
version=$(docker exec p7-caddy caddy version)
members=$(docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' p7net)
grep -Fxq p7-caddy <<< "$members"
printf 'CADDY_VERSION=%s\\n' "$version"
`);
    result.caddy.version = ready.get('CADDY_VERSION') || null;
    if (!result.caddy.version) fail('Caddy 未返回版本。', '请检查 p7-caddy 容器状态后重试。', 3);
    result.ready = true;
  } catch (error) {
    process.exitCode = error.exitCode || 3;
    result.error = { message: error.message, hint: error.hint };
    if (error.plan) result.plan = error.plan;
    if (!json) {
      if (error.plan) process.stderr.write(JSON.stringify(error.plan, null, 2) + '\n');
      process.stderr.write([error.message, error.hint].filter(Boolean).join(' ') + '\n');
    }
  }

  if (approvedResources) return result;
  if (json) process.stdout.write(JSON.stringify(result) + '\n');
  else if (result.ready) process.stdout.write('已就绪\n');
}

// 实现说明
// 主机检查读取 os-release、df、meminfo、uname、timedatectl，并用 curl 探测镜像仓库。
// 端口检查用 ss、docker ps 和 docker port 核对宿主监听与容器端口映射。
// Docker 用 command -v 和 docker info 探测，确认后用 apt-get 和 systemctl 安装启用。
// 网络用 docker network inspect/create 检查和创建 p7net。
// Caddy 用 mkdir 和禁止覆盖的重定向准备配置，用 inspect、start、pull、run 处理容器。
// 就绪检查用 docker exec 获取 Caddy 版本，用 docker network inspect 检查成员。
// 真机需验证包源和镜像下载、端口监听归属（包括 IPv6 和 Docker 代理）、
// Caddy 挂载、重跑与中断后的恢复，以及容器实际启动和网络就绪。

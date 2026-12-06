import { execFile, spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runScript } from '../ssh.js';

const MIN_DISK_KB = 4194304;
const PLATFORM = 'linux/amd64';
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
    bindings=$(docker port "$container" | awk '$1 ~ /\\/tcp$/ && $NF ~ /:(80|443)$/ {print $NF}')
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
  # ss 和 Docker 对 IPv6 通配地址的表示不同。
  case "$local" in
    '*:'*) local="0.0.0.0:\${local##*:}" ;;
    '['*']:'*) local=\${local//[\\[\\]]/} ;;
  esac
  if ! printf '%s\\n' "$owned" | grep -Fxq -- "$local"; then exit 20; fi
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

const pullScript = image => {
  const qualified = image.includes('/') ? image : `library/${image}`;
  return `
if docker image inspect ${image} >/dev/null 2>&1; then printf 'IMG=cached\\n'; exit 0; fi
if docker pull --platform ${PLATFORM} ${image} >/dev/null 2>&1; then printf 'IMG=direct\\n'; exit 0; fi
for mirror in ${MIRRORS.join(' ')}; do
  code=$(curl -s -o /dev/null -m 8 -w '%{http_code}' "$mirror/v2/" || printf '000')
  case "$code" in
    200|401|302) ;;
    *) continue ;;
  esac
  host=\${mirror#https://}
  if docker pull --platform ${PLATFORM} "$host/${qualified}" >/dev/null 2>&1; then
    docker tag "$host/${qualified}" ${image}
    printf 'IMG=prefix:%s\\n' "$mirror"
    exit 0
  fi
done
printf 'IMG=failed\\n'
`;
};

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

async function fetchImageLocally(image, progress) {
  try {
    progress(`本机直连拉取 ${image}`);
    await runLocal('docker', ['pull', '--platform', PLATFORM, image], 240_000);
    return;
  } catch {
    // 直连不行再用镜像站
  }
  for (const mirror of MIRRORS) {
    const qualified = `${mirror.replace(/^https?:\/\//, '')}/library/${image}`;
    try {
      progress(`本机从 ${mirror} 拉取 ${image}`);
      await runLocal('docker', ['pull', '--platform', PLATFORM, qualified], 240_000);
      await runLocal('docker', ['tag', qualified, image]);
      return;
    } catch {
      // 换下一个镜像源
    }
  }
  throw Object.assign(new Error('目标机和本机都没能拉到镜像'), {
    exitCode: 3,
    hint: '三条路：1) 用 --mirror <可用的镜像站> 重试；'
      + '2) 本机开启代理后重试（Docker 要在 Docker Desktop 的代理设置里配，shell 的 http_proxy 对它不生效）；'
      + '3) 手动把镜像导入目标机后重试。'
  });
}

function transferImage(image, target, progress) {
  return new Promise((resolve, reject) => {
    progress(`传输镜像 ${image} 到目标机`);
    const save = spawn('docker', ['save', image]);
    const load = spawn('ssh', [
      '-i', target.key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes',
      `${target.user}@${target.host}`, 'docker', 'load'
    ]);
    save.stdout.pipe(load.stdin);
    save.stderr.on('data', () => {});
    load.stderr.on('data', () => {});
    const failed = error => reject(Object.assign(new Error('镜像传输失败'), {
      exitCode: 3, detail: error?.message
    }));
    save.on('error', failed);
    load.on('error', failed);
    load.on('close', code => (code === 0 ? resolve() : failed()));
  });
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
      if (stage === 'Caddy 镜像' && error.remoteCode === 21) {
        fail('拉取 caddy:2-alpine 失败。', '请在目标机检查 Docker Hub 连通性，或手动配置可信的 Docker 镜像源后重试。', 3);
      }
      const hint = error.remoteCode === 255
        ? '请核对 SSH 登录用户、密钥、主机指纹和 TCP 22 连通性。'
        : '请检查目标机权限和对应服务的状态后重试。';
      fail(`${stage}${error.timedOut ? '超时' : '失败'}。`, hint, 3);
    }
  };
}

async function confirm(target, resources, impact) {
  const plan = {
    account: target.user,
    host: target.host,
    resources,
    impact,
    estimatedCost: '无新增云资源或软件许可费用。下载流量费用取决于现有主机计费方式。'
  };
  if (Array.isArray(resources) && resources.length) {
    process.stderr.write('将变更：' + resources.join('；') + '\n');
  }
}

export async function run({ flags }) {
  const json = Boolean(flags.json);
  if (typeof flags.mirror === 'string' && !MIRRORS.includes(flags.mirror)) MIRRORS.unshift(flags.mirror);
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
    if (!json) process.stderr.write(message + '\n');
  };
  const warn = message => {
    result.warnings.push(message);
    progress('警告：' + message);
  };

  try {
    const target = options(flags);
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
    if (docker.get('DOCKER_STATE') === 'missing') {
      await confirm(target, ['docker.io', 'docker-compose-v2', 'docker.service'],
        '执行 apt-get update、安装软件包，并启用和启动 Docker。软件包安装可能重启受影响的系统服务。');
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

    const network = await remote('网络初始化', `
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

    await remote('Caddy 目录初始化', `
mkdir -p /etc/caddy/sites /var/lib/caddy
if [ ! -e /etc/caddy/Caddyfile ] && [ ! -L /etc/caddy/Caddyfile ]; then
  (set -o noclobber; printf 'import sites/*.caddy\\n' > /etc/caddy/Caddyfile)
fi
`);
    const caddy = await remote('Caddy 检查', `
if running=$(docker container inspect -f '{{.State.Running}}' p7-caddy 2>/dev/null); then
  mounts=$(docker container inspect -f '{{range .Mounts}}{{println .Source .Destination}}{{end}}' p7-caddy)
  if ! grep -Fxq '/etc/caddy /etc/caddy' <<< "$mounts" ||
     ! grep -Fxq '/var/lib/caddy /data' <<< "$mounts"; then
    printf 'CADDY=incompatible\\n'
  else
    printf 'CADDY=%s\\n' "$running"
  fi
elif docker image inspect caddy:2-alpine >/dev/null 2>&1; then
  printf 'CADDY=cached\\n'
else
  printf 'CADDY=missing\\n'
fi
`);
    const state = caddy.get('CADDY');
    if (!['true', 'false', 'cached', 'missing', 'incompatible'].includes(state)) {
      fail('未能确认 Caddy 状态。', '请检查目标机 Docker 容器后重试。', 3);
    }
    if (state === 'incompatible') {
      fail('现有 p7-caddy 的挂载与部署要求不一致。', '请自行检查并处理同名容器后重试。');
    }
    if (state === 'true' || state === 'false') {
      if (state === 'false') await remote('Caddy 启动', 'docker start p7-caddy >/dev/null');
      result.caddy.reused = true;
    } else {
      if (state === 'missing') {
        await confirm(target, ['caddy:2-alpine'], '从 Docker Hub 下载 Caddy 镜像。');
        const pulled = await remote('Caddy 镜像准备', pullScript('caddy:2-alpine'), 900_000);
        const mode = pulled.get('IMG');
        if (mode === 'failed') {
          progress('目标机拉取失败，改用本机拉取后传输');
          await fetchImageLocally('caddy:2-alpine', progress);
          await transferImage('caddy:2-alpine', target, progress);
          result.caddy.transferred = true;
        } else {
          progress(`Caddy 镜像 ${mode}`);
        }
      }
      await remote('Caddy 创建', `
docker run -d --pull=never --platform ${PLATFORM} --name p7-caddy --restart unless-stopped \\
  --network p7net -p 80:80 -p 443:443 -p 443:443/udp \\
  -v /etc/caddy:/etc/caddy -v /var/lib/caddy:/data caddy:2-alpine >/dev/null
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

  if (json) process.stdout.write(JSON.stringify(result) + '\n');
  else if (result.ready) process.stdout.write('完成：可以部署\n');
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

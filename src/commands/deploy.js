import { buildImage } from '../build.js';
import { createHash, randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadCredentials } from '../credentials.js';
import { readDnsMeta, revokeDns } from '../dns.js';
import { ensureOwner } from '../owner.js';
import { readDomains, rememberDomain } from '../domains.js';
import { updateHosts } from '../hosts.js';
import { local, transferImage } from '../image.js';
import { createClients, buildRequest, dnsPkg, describeError } from '../providers/aliyun/client.js';
import { runScript } from '../ssh.js';

const textFlag = value => typeof value === 'string' ? value : null;
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const write = (path, content) => `printf '%s\\n' ${quote(content)} > "${path}"`;
const good = code => /^[23]\d\d$/.test(code);
const normalizedIP = ip => isIP(ip) === 6 ? new URL(`http://[${ip}]/`).hostname : ip;
export const sameIP = (a, b) => normalizedIP(a) === normalizedIP(b);

function fail(message, exitCode = 3) {
  throw Object.assign(new Error(message), { exitCode });
}

// 优先比较完整 ID。跨机加载会重写 ID，此时比对层列表和影响运行的配置。
const IMAGE_FIELDS = ['Entrypoint', 'Cmd', 'Env', 'WorkingDir', 'User'];
const imageValue = value => (value === undefined || value === '' ? null : value);

function sameImage(metadata, remoteId, layersJson, configJson) {
  if (remoteId === metadata.Id) return true;
  let layers;
  let config;
  try {
    layers = JSON.parse(layersJson);
    config = JSON.parse(configJson);
  } catch {
    return false;
  }
  if (JSON.stringify(layers) !== JSON.stringify(metadata.RootFS?.Layers ?? null)) return false;
  return IMAGE_FIELDS.every(field =>
    JSON.stringify(imageValue(config?.[field])) === JSON.stringify(imageValue(metadata.Config?.[field])));
}

const lock = `mkdir -p /srv/.p7deploy
exec 9>>/srv/.p7deploy/lock
flock -x 9`;

export function candidateHint({ host, app }) {
  return `有一次未完成的发布。确认发布已停止后，运行 p7deploy deploy --host ${host} --app ${app} --forget-candidate（如有需要，沿用 --user 和 --key）。`;
}

// 调用方持有主机锁。旧版标记没有 startedAt，使用文件修改时间。
export const candidateCheck = String.raw`
check_candidate() {
  [ ! -L "$1" ] || return 1
  [ -e "$1" ] || return 0
  [ -f "$1" ] || return 1
  if python3 - "$1" <<'PYTHON'
import datetime
import json
import os
import re
import sys
import time

path = sys.argv[1]
with open(path) as source:
    raw = source.read().strip()
if re.fullmatch(r"[0-9]{8}t[0-9]{9}z-[0-9a-f]{8}", raw):
    started = os.stat(path).st_mtime
else:
    try:
        stamp = datetime.datetime.fromisoformat(json.loads(raw)["startedAt"].replace("Z", "+00:00"))
        if stamp.tzinfo is None:
            sys.exit(1)
        started = stamp.timestamp()
    except (ValueError, TypeError, KeyError, AttributeError):
        sys.exit(1)
sys.exit(0 if time.time() - started > 1800 else 1)
PYTHON
  then rm -f -- "$1"
  else return 1
  fi
}
`;

export function deepRouteOption(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\/(?!\/)[^\s\\#]*$/.test(value) || /[\x00-\x1f\x7f]/.test(value)) {
    fail('--deep-route 必须提供以 / 开头的站内路径。', 2);
  }
  return value;
}

export const containerProbe = `
probe() {
  if docker exec "$id" sh -c 'command -v curl >/dev/null 2>&1'; then
    docker exec "$id" curl -q --noproxy '*' --globoff -sI -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:8080$1" || true
  else
    out=$(docker exec "$id" wget -q -T 10 -S -O /dev/null "http://127.0.0.1:8080$1" 2>&1 || true)
    printf '%s' "$out" | awk '/HTTP\\//{print $2; exit}'
  fi
}
# 慢启动应用在预热期会没有响应，容器内探针最多等 60 秒。
wait_probe() {
  local code=''
  for attempt in $(seq 1 30); do
    code=$(probe "$1")
    [[ "$code" =~ ^[23][0-9]{2}$ ]] && { printf '%s' "$code"; return; }
    sleep 2
  done
  printf '%s' "$code"
}
`;

export async function resolveDoh(domain, type) {
  // fake-ip 代理会让系统 DNS 返回假地址，优先通过 DoH 查询。
  const url = new URL('https://dns.alidns.com/resolve');
  url.search = new URLSearchParams({ name: domain, type });
  const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: 'error' });
  if (response.status !== 200) throw new Error(`DoH HTTP ${response.status}`);
  const records = await response.json();
  return Array.isArray(records?.Answer) ? records.Answer.map(answer => answer?.data) : [];
}

export async function probeHttps(domain, host, budget) {
  const origin = new URL(`https://${domain}/`);
  // fake-ip 代理会让系统 DNS 返回假地址，用 --resolve 固定连接目标机。
  const resolve = `${origin.hostname}:443:${normalizedIP(host)}`;
  let url = origin;
  const deadline = Date.now() + budget;
  for (let hops = 0; ; hops += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { error: '请求超时' };
    const response = await local('curl', ['-q', '--noproxy', '*', '--resolve', resolve, '--globoff', '-s', '-m',
      String(remaining / 1000), '-o', '/dev/null', '-w', '%{http_code} %{remote_ip} %{redirect_url}', url.href],
    remaining + 100).catch(() => null);
    if (!response) return { error: 'GET 请求失败' };
    const [, code, ip, redirect] = /^(\d{3})(?: (\S+))?(?: (.*))?$/.exec(response) ?? [];
    if (!code || !sameIP(ip, host)) return { code, ip, error: '响应 IP 与目标机不符' };
    if (/^2\d\d$/.test(code)) return { code, ok: true };
    if (!/^3\d\d$/.test(code) || !redirect) return { code, ip };
    if (hops === 5) return { code, ip, error: '重定向超过 5 跳', terminal: true };
    const next = URL.canParse(redirect, url) ? new URL(redirect, url) : null;
    if (!next || next.origin !== origin.origin || next.username || next.password) {
      return { code, ip, error: '重定向目标必须与原 HTTPS 地址同源', terminal: true };
    }
    url = next;
  }
}

function options(flags) {
  const host = textFlag(flags.host);
  const image = textFlag(flags.image);
  const app = textFlag(flags.app);
  const domain = textFlag(flags.domain)?.toLowerCase().replace(/\.$/, '') ?? null;
  const { user = 'root', key = '~/.ssh/p7deploy_ed25519' } = flags;
  if (!host || !isIP(host) || host.includes('%')) fail('--host 必须提供目标机 IP。', 2);
  if (flags.build === true && flags.image !== undefined) fail('--image 与 --build 互斥。', 2);
  if (flags.build === true && flags['approve-plan'] !== undefined) {
    fail('批准构建后的发布计划时，请用计划中的 --image 替换 --build。', 2);
  }
  if (flags['forget-candidate'] !== true && flags.build !== true && (!image || !image.split('/').at(-1).includes(':') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/:\[\]-]*:[\w][\w.-]{0,127}$/.test(image))) {
    fail('请提供 --build 或带 tag 的本地镜像 --image。', 2);
  }
  if (!/^[a-z0-9-]{2,40}$/.test(app ?? '')) fail('--app 必须为 2–40 个小写字母、数字或连字符。', 2);
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
  if (flags.domain !== undefined && (!domain || domain.length > 253 ||
      !new RegExp(`^${label}(?:\\.${label})+$`).test(domain) || isIP(domain))) fail('--domain 无效。', 2);
  if (typeof user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) fail('--user 无效。', 2);
  if (typeof key !== 'string' || !key) fail('--key 缺少路径。', 2);
  return { host, image, app, domain, user, key: key.startsWith('~/') ? join(homedir(), key.slice(2)) : key };
}

async function dnsCall(client, name, params) {
  try {
    const method = name[0].toLowerCase() + name.slice(1);
    return (await client[method](buildRequest(dnsPkg, name, params))).body;
  } catch (error) {
    const { hint } = describeError(error);
    fail(`DNS ${name} 失败。${hint ?? ''}`);
  }
}

async function* pages(client, name, params, items) {
  const pageSize = 100;
  for (let pageNumber = 1; ; pageNumber += 1) {
    const body = await dnsCall(client, name, { ...params, pageSize, pageNumber });
    const rows = items(body);
    yield* rows;
    if (!rows.length || (body.totalCount == null
      ? rows.length < pageSize : pageNumber * pageSize >= body.totalCount)) return;
  }
}

async function dnsRecord(client, domain, host) {
  let zone = '';
  for await (const { domainName } of pages(client, 'DescribeDomains', {}, body => body.domains?.domain ?? [])) {
    const name = domainName.toLowerCase();
    if ((domain === name || domain.endsWith('.' + name)) && name.length > zone.length) zone = name;
  }
  if (!zone) fail('阿里云账号中找不到域名所属的主域。', 2);
  const rr = zone === domain ? '@' : domain.slice(0, -zone.length - 1);
  const type = isIP(host) === 6 ? 'AAAA' : 'A';
  let existing;
  for await (const record of pages(client, 'DescribeDomainRecords',
    { domainName: zone, RRKeyWord: rr, typeKeyWord: type, searchMode: 'COMBINATION' },
    body => body.domainRecords?.record ?? [])) {
    if (record.RR?.toLowerCase() !== rr || record.type !== type) continue;
    if (!sameIP(record.value, host)) fail(`DNS ${rr}.${zone} 已有不同的 ${type} 记录。`, 2);
    existing ??= record.recordId;
  }
  return { zone, rr, type, existing };
}

async function autoDomain(client, baseDomain, app) {
  let zone = '';
  for await (const { domainName } of pages(client, 'DescribeDomains', {}, body => body.domains?.domain ?? [])) {
    const name = domainName.toLowerCase();
    if (baseDomain && name !== baseDomain) continue;
    if (name.length > zone.length) zone = name;
  }
  if (!zone) {
    fail('账号里没有可用域名，无法自动生成访问域名。请用 --domain 指定，或加 --no-dns。', 2);
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const label = randomBytes(3).toString('hex');
    const rr = `${label}.app`;
    let taken = false;
    for await (const record of pages(client, 'DescribeDomainRecords',
      { domainName: zone, RRKeyWord: rr, typeKeyWord: 'A', searchMode: 'COMBINATION' },
      body => body.domainRecords?.record ?? [])) {
      if (String(record.RR ?? '').toLowerCase() === rr) {
        taken = true;
        break;
      }
    }
    if (!taken) return `${rr}.${zone}`;
  }
  fail('连续生成的随机域名都被占用，请用 --domain 指定。', 3);
}

function composeFile(app, tag) {
  return `services:
  "${app}":
    image: ${tag}
    pull_policy: never
    restart: unless-stopped
    expose:
      - "8080"
    volumes:
      - ./data:/app/data
    networks:
      - p7net
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"

networks:
  p7net:
    external: true`;
}

function siteFile(app, domain) {
  return `# p7deploy:app=${app}
${domain} {
  encode zstd gzip
  reverse_proxy ${app}:8080
  log {
    output file /data/logs/${app}.log {
      roll_size 10MiB
      roll_keep 5
    }
  }
}`;
}

export async function poll(seconds, check) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const result = await check(deadline - Date.now()).catch(() => null);
    if (result) return result;
    if (Date.now() < deadline) await delay(Math.min(5000, deadline - Date.now()));
  }
  return null;
}

export async function run({ flags }) {
  const result = {
    host: textFlag(flags.host), app: textFlag(flags.app), image: textFlag(flags.image),
    imageId: null, domain: textFlag(flags.domain),
    dns: { mode: 'skipped', recordId: null }, caddy: { written: false, reloaded: false },
    container: { state: null, id: null }, checks: { root: null, deep: null, https: null },
    ready: false, warnings: [], error: null
  };
  const progress = message => { if (!flags.json) process.stderr.write(message + '\n'); };
  let cleanupCandidate;
  try {
    const target = options(flags);
    const { host, user, app } = target;
    const deepRoute = deepRouteOption(flags['deep-route']);
    let { image } = target;
    const dir = `/srv/${app}`;
    const candidate = `${dir}/releases/candidate`;
    if (flags['forget-candidate'] === true) {
      const read = `if [ -f "${candidate}" ]; then printf 'DIGEST=%s\\n' "$(sha256sum -- "${candidate}" | cut -d ' ' -f 1)"; fi`;
      const fields = await runScript(target, `${lock}\n${read}`);
      const digest = fields.get('DIGEST');
      if (digest) {
        const plan = { command: 'deploy --forget-candidate', account: user, host,
          resources: { app, candidate, digest }, impact: '删除未完成发布的候选标记。', estimatedCost: 0 };
        const token = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
        if (flags['approve-plan'] !== token) {
          result.plan = { ...plan, token };
          fail(`请核对计划后使用 --approve-plan ${token} 执行。`, 2);
        }
        await runScript(target, `${lock}
[ "$(sha256sum -- "${candidate}" | cut -d ' ' -f 1)" = ${quote(digest)} ]
rm -f -- "${candidate}"`);
      }
      const message = '已清除废弃的候选标记';
      process.stdout.write((flags.json ? JSON.stringify({ host, app, message }) : message) + '\n');
      return;
    }
    const built = flags.build === true ? await buildImage(app, flags) : null;
    if (built) result.image = image = built.tag;
    const checkCandidate = `${candidateCheck}
check_candidate "${candidate}" || exit 24`;
    let domain = target.domain;
    let credentials;
    let dns;
    if (!flags['no-dns']) {
      credentials = await loadCredentials();
      if (credentials) {
        dns = createClients(credentials, 'cn-shanghai').dns;
        if (!domain) {
          const saved = (await readDomains())[app];
          if (saved) {
            domain = saved;
            result.reusedDomain = true;
            progress(`复用上次的域名 ${domain}`);
          } else {
            domain = await autoDomain(dns, textFlag(flags['base-domain']), app);
            result.generatedDomain = true;
            await rememberDomain(app, domain);
            progress(`未指定域名，自动生成 ${domain}`);
          }
        }
      } else if (domain) {
        fail('没有可用的阿里云凭据，请运行 p7deploy auth 或使用 --no-dns。', 2);
      }
    }
    result.domain = domain;
    progress(`目标 ${host}（${user}）`);
    const remote = async (stage, script, timeout) => {
      try {
        return await runScript(target, script, timeout);
      } catch (error) {
        if (error.remoteCode === 20) fail('已有站点文件属于其他域名或格式无法确认。', 2);
        if (error.remoteCode === 21) fail('Caddy 校验失败，已撤回本次站点配置。');
        if (error.remoteCode === 22) fail('Caddy 重载失败，已撤回本次站点配置。');
        if (error.remoteCode === 24) fail(candidateHint(target), 2);
        if (error.remoteCode === 23) fail('目标容器或候选发布已变化，请重新部署。');
        fail(`${stage}${error.timedOut ? '超时' : '失败'}。`);
      }
    };

    let metadata;
    try {
      metadata = built?.metadata ?? JSON.parse(await local('docker', ['image', 'inspect', '--format', '{{json .}}', image]));
    } catch {
      fail('无法检查本地镜像，请核对 --image 和 Docker 状态。', 2);
    }
    const { Id: imageId, Os: os, Architecture: arch } = metadata;
    if (os !== 'linux' || arch !== 'amd64' || !/^sha256:[a-f0-9]{64}$/.test(imageId)) {
      fail('本地镜像必须是 linux/amd64，且具有完整的 image ID。', 2);
    }
    result.imageId = imageId;
    const ts = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase() + '-' + randomBytes(4).toString('hex');
    const tag = `${app}:rel-${ts}`;
    const release = `${dir}/releases/${ts}`;
    const compose = composeFile(app, tag);
    const site = domain ? siteFile(app, domain) : null;
    const sitePath = `/etc/caddy/sites/${app}.caddy`;
    const project = /^[a-z0-9]/.test(app) ? app : `p7_${app}`;
    const existingContainers = `docker ps -a --no-trunc --filter label=com.docker.compose.project=${project} --format '{{.ID}}' | sort`;
    const siteGuard = domain ? `
if [ -L "${sitePath}" ]; then exit 20; fi
if [ -e "${sitePath}" ]; then
  if [ -f "${sitePath}" ] && [ "$(head -n 1 "${sitePath}")" = "# p7deploy:app=${app}" ]; then
    :
  elif [ -f "${sitePath}" ] && [ "$(cat "${sitePath}")" = ${quote(site)} ]; then
    :
  else
    exit 20
  fi
fi` : '';
    const snapshot = await remote('部署预检', `
${lock}
${checkCandidate}
${siteGuard}
ids=$(${existingContainers})
printf 'RUNNING=%s\\n' "$(tr '\\n' ' ' <<< "$ids")"
if docker image inspect ${imageId} >/dev/null 2>&1; then printf 'CACHED=yes\\nREUSE_ID=%s\\n' ${imageId}; fi
cur=$(cat ${dir}/releases/current 2>/dev/null || true)
if ! docker image inspect ${imageId} >/dev/null 2>&1 && [ -n "$cur" ] && [ -f "${dir}/releases/$cur/image_id" ]; then
  prev=$(cat "${dir}/releases/$cur/image_id")
  [[ "$prev" =~ ^sha256:[a-f0-9]{64}$ ]] || exit 25
  printf 'PREV_ID=%s\\n' "$prev"
  printf 'PREV_LAYERS=%s\\n' "$(docker image inspect -f '{{json .RootFS.Layers}}' "$prev")"
  printf 'PREV_CONFIG=%s\\n' "$(docker image inspect -f '{{json .Config}}' "$prev")"
fi
if [ -f ${dir}/owner.json ]; then printf 'OWNER=%s\\n' "$(cat ${dir}/owner.json)"; fi
`);
    const active = snapshot.get('RUNNING')?.trim() ?? '';
    const remoteOwner = snapshot.get('OWNER')?.trim();
    const ownerId = await ensureOwner();
    if (remoteOwner && remoteOwner !== ownerId && flags.force !== true) {
      fail(`应用 ${app} 已由另一个部署端占用（归属 ${remoteOwner.slice(0, 8)}）。换一个 --app 名称，或确认接管后加 --force。`, 2);
    }
    let dnsPrincipal;
    let record;
    if (domain && dns) {
      dnsPrincipal = credentials?.accessKeyId;
      record = await dnsRecord(dns, domain, host);
    }
    const previous = record ? await readDnsMeta(target, app) : null;
    const oldDns = previous?.domain && previous.domain !== domain ? previous : null;
    if (active || oldDns || flags['approve-plan'] !== undefined) {
      const plan = {
        account: user, host, resources: { app, containers: active.split(' ').filter(Boolean), image, imageId, domain, oldDns, ...(deepRoute ? { deepRoute } : {}),
          dns: record ? { zone: record.zone, rr: record.rr, type: record.type, recordId: record.existing ?? null } : null },
        impact: [active && '替换现有容器，运行中的服务可能短暂中断。',
          oldDns && '清理旧域名登记及符合条件的自建解析。'].filter(Boolean).join(' '),
        estimatedCost: '不创建付费资源，流量按现有套餐计费。'
      };
      const token = createHash('sha256').update(JSON.stringify([plan, dnsPrincipal])).digest('hex');
      if (flags['approve-plan'] !== token) {
        result.plan = { ...plan, token };
        progress(JSON.stringify(result.plan, null, 2));
        fail(`请核对部署计划后用 --approve-plan ${token} 执行。${built ? ` 请用 --image ${image} 替换 --build，沿用已构建的镜像。` : ''}`, 2);
      }
    }

    let cachedId = snapshot.get('CACHED') === 'yes' ? imageId : null;
    if (!cachedId) {
      const prevId = snapshot.get('PREV_ID');
      if (prevId && sameImage(metadata, prevId, snapshot.get('PREV_LAYERS'), snapshot.get('PREV_CONFIG'))) {
        cachedId = prevId;
      }
    }
    const cached = Boolean(cachedId);
    const reuseId = cachedId || imageId;
    if (!cached) {
      progress(`传输镜像 ${image} 到目标机`);
      await local('docker', ['image', 'tag', imageId, tag]);
      try {
        await transferImage(tag, target);
      } finally {
        await local('docker', ['image', 'rm', tag]).catch(() => {
          result.warnings.push('本地临时发布 tag 清理失败。');
        });
      }
    }
    const verified = await remote('镜像核对', `
${cached ? `docker image tag ${reuseId} ${tag}` : ''}
printf 'REMOTE_ID=%s\\n' "$(docker image inspect -f '{{.Id}}' ${tag})"
printf 'REMOTE_LAYERS=%s\\n' "$(docker image inspect -f '{{json .RootFS.Layers}}' ${tag})"
printf 'REMOTE_CONFIG=%s\\n' "$(docker image inspect -f '{{json .Config}}' ${tag})"
`);
    const remoteImageId = verified.get('REMOTE_ID');
    if (!remoteImageId) fail('镜像核对失败。', undefined, 3);
    if (!sameImage(metadata, remoteImageId, verified.get('REMOTE_LAYERS'), verified.get('REMOTE_CONFIG'))) {
      fail('目标机上的镜像与本地不一致：层或运行配置不同。', undefined, 3);
    }
    result.deployedImageId = remoteImageId;
    progress(`镜像 ${image} 已与本地一致（${imageId}）`);

    const marker = JSON.stringify({ ts, startedAt: new Date().toISOString(), pid: process.pid });
    const ownsCandidate = `[ "$(cat "${candidate}" 2>/dev/null)" = ${quote(marker)} ]`;
    const guard = `${lock}
${ownsCandidate} || exit 23`;
    cleanupCandidate = () => runScript(target, `${lock}
if ${ownsCandidate}; then rm -f -- "${candidate}"; fi`);
    const composer = `cd "${dir}"
if docker compose version >/dev/null 2>&1; then compose=(docker compose)
else compose=(docker-compose); fi`;
    const started = await remote('准备发布并启动容器', `
${lock}
${checkCandidate}
${siteGuard}
ids=$(${existingContainers})
[ "$(xargs <<< "$ids")" = ${quote(active)} ] || exit 23
mkdir -p "${dir}/data" "${dir}/logs" "${dir}/releases"
printf '%s\n' ${quote(ownerId)} > ${dir}/owner.json
mkdir "${release}"
${write(release + '/docker-compose.yml', compose)}
${write(release + '/image_id', remoteImageId)}
${site ? write(release + '/site.caddy', site) : ''}
${write(release + '/current', ts)}
if [ -f "${dir}/docker-compose.yml" ]; then cp "${dir}/docker-compose.yml" "${release}/previous-compose.yml"; fi
if [ -f "${sitePath}" ]; then cp "${sitePath}" "${release}/previous-site.caddy"; fi
${write(release + '/candidate', marker)}
mv "${release}/candidate" "${candidate}"
cp "${release}/docker-compose.yml" "${release}/active-compose.yml"
mv "${release}/active-compose.yml" "${dir}/docker-compose.yml"
${composer}
[ "$(docker image inspect -f '{{.Id}}' ${tag})" = "${remoteImageId}" ]
"\${compose[@]}" -p ${project} up -d --force-recreate
id=$("\${compose[@]}" -p ${project} ps -q -- "${app}")
[ -n "$id" ]
printf 'ID=%s\\n' "$id"
`, 180_000);
    const id = started.get('ID');
    if (!/^[a-f0-9]{12,64}$/.test(id ?? '')) fail('未能取得应用容器 ID。');
    result.container = { state: 'started', id };
    progress(`容器 ${app} 已启动`);

    if (record) {
      // 换了域名：先撤销上一条由本工具创建的解析，避免留孤儿记录。
      if (JSON.stringify(await readDnsMeta(target, app)) !== JSON.stringify(previous)) {
        fail('旧域名登记已变化，请重新部署。', 2);
      }
      if (previous?.domain && previous.domain !== domain) {
        if (previous.created !== true) {
          await remote('清理旧域名登记', `${guard}
rm -f -- "${dir}/dns.json"`);
          result.warnings.push('旧域名是用户自建解析，未改动');
        } else {
          const revoked = await revokeDns(target, app, dns, previous);
          if (revoked.removed) progress(`已撤销旧域名解析 ${previous.domain}`);
          else if (revoked.reason) result.warnings.push(`旧域名解析未撤销：${revoked.reason}`);
        }
      }
      // 容器启动期间 DNS 可能变化，写入前重新检查。
      const { zone, rr, type, existing } = await dnsRecord(dns, domain, host);
      if (zone !== record.zone) fail('域名所属主域已变化，请重新部署。');
      let recordId = existing;
      // 重跑时，只有同一条已登记的自建记录可以沿用归属。
      const owned = previous?.created === true && previous.domain === domain &&
        existing && String(previous.recordId) === String(existing) && sameIP(previous.value, host);
      let createdAt = owned ? previous.createdAt : null;
      const created = !existing || Boolean(owned);
      if (!recordId) {
        createdAt = new Date().toISOString();
        const intent = JSON.stringify({ domain, zone, rr, type, value: host, createdAt });
        await remote('登记 DNS 创建意图', `${guard}
${write(release + '/pending-dns.json', intent)}`);
        ({ recordId } = await dnsCall(dns, 'AddDomainRecord', { domainName: zone, RR: rr, type, value: host }));
      }
      if (!recordId) fail('未能取得 DNS RecordId。');
      result.dns = { mode: existing ? 'reused' : 'created', recordId };
      await remote('保存 DNS 记录', `${guard}
${write(release + '/dns.json', JSON.stringify({ zone, domain, rr, recordId, value: host, createdAt, created }))}
mv "${release}/dns.json" "${dir}/dns.json"
rm -f "${release}/pending-dns.json"`);
    }

    if (site) {
      await remote('配置 Caddy', `
${guard}
${siteGuard}
mkdir -p /etc/caddy/sites
tmp=$(mktemp /etc/caddy/sites/.p7deploy.XXXXXXXX)
trap 'rm -f "$tmp"' EXIT
cp "${release}/site.caddy" "$tmp"
chmod 644 "$tmp"
mv "$tmp" "${sitePath}"
restore() {
  if [ -f "${release}/previous-site.caddy" ]; then
    cp "${release}/previous-site.caddy" "$tmp"
    mv "$tmp" "${sitePath}"
  else
    rm -f "${sitePath}"
  fi
}
if ! docker exec p7-caddy caddy validate --config /etc/caddy/Caddyfile; then restore; exit 21; fi
if ! docker exec p7-caddy caddy reload --config /etc/caddy/Caddyfile; then restore; exit 22; fi
`);
      result.caddy = { written: true, reloaded: true };
      progress(`站点 ${domain} 已写入并 reload`);
    }

    let dnsReady = true;
    let httpsCheck = {};
    let httpsResponse = {};
    if (domain) {
      const resolver = new Resolver({ timeout: 2000, tries: 1 });
      const type = isIP(host) === 6 ? 'AAAA' : 'A';
      dnsReady = Boolean(await poll(180, async () => {
        const addresses = await resolveDoh(domain, type).catch(() =>
          type === 'AAAA' ? resolver.resolve6(domain) : resolver.resolve4(domain));
        return addresses.some(address => sameIP(address, host));
      }));
      if (dnsReady) progress(`解析已生效 ${host}`);
      else {
        result.warnings.push('等待 DNS 解析超时。');
        progress('警告：等待 DNS 解析超时。');
      }
      const https = await poll(300, async remaining => {
        const check = await probeHttps(domain, host, Math.min(10_000, remaining));
        httpsCheck = check;
        if (check.code && check.code !== '000') httpsResponse = check;
        return check.ok || check.terminal;
      });
      result.checks.https = httpsResponse.code ?? httpsCheck.code ?? null;
      if (https && httpsCheck.ok) progress('证书已签发');
    }

    const checks = await remote('容器验收', `
${guard}
docker inspect -f 'RUNNING={{.State.Running}}
IMAGE={{.Image}}' "${id}"
id=${quote(id)}
${containerProbe}
printf 'ROOT=%s\\n' "$(wait_probe /)"
${deepRoute ? `printf 'DEEP=%s\\n' "$(wait_probe ${quote(deepRoute)})"` : ''}
${domain ? '' : `
ip=$(docker inspect -f '{{with index .NetworkSettings.Networks "p7net"}}{{.IPAddress}}{{end}}' "${id}")
access=
if [ -n "$ip" ]; then
  access=$(curl -q --noproxy '*' -sI -m 10 -o /dev/null -w '%{http_code}' "http://$ip:8080/" || true)
fi
printf 'IP_HTTP=%s\\nIP=%s\\n' "$access" "$ip"`}
`);
    result.container.state = checks.get('RUNNING') === 'true' ? 'running' : 'stopped';
    result.checks.root = checks.get('ROOT') || null;
    result.checks.deep = checks.get('DEEP') || null;
    const failures = [];
    if (result.container.state !== 'running') failures.push('容器未运行');
    if (checks.get('IMAGE') !== remoteImageId) failures.push('容器镜像与本次发布不一致');
    if (!good(result.checks.root)) failures.push(`首页检查未通过（${result.checks.root || '无响应'}）`);
    if (deepRoute && !good(result.checks.deep)) failures.push(`深路由 ${deepRoute} 检查未通过（${result.checks.deep || '无响应'}）`);
    if (domain && !dnsReady) failures.push('解析未生效');
    if (domain && !httpsCheck.ok) {
      failures.push(`HTTPS 检查未通过（状态码 ${result.checks.https || '无响应'}，remote_ip ${(httpsResponse.code ? httpsResponse.ip : httpsCheck.ip) || '无'}，已按 --resolve 固定到目标机${httpsCheck.error ? '，' + httpsCheck.error : ''}）`);
    }
    if (!domain && !good(checks.get('IP_HTTP'))) failures.push(`直连检查未通过（${checks.get('IP_HTTP') || '无响应'}）`);
    if (failures.length) {
      const hint = (domain
        ? !httpsCheck.ok && /^(502|503|504)$/.test(httpsResponse.code) && sameIP(httpsResponse.ip, host)
        : /^(502|503|504)$/.test(String(checks.get('IP_HTTP') ?? '')))
        ? '应用可能尚未就绪、只监听 127.0.0.1，或监听非 8080 端口。'
        : '';
      fail(`部署验收失败：${failures.join('；')}。${hint}`);
    }

    // 验收通过后才记住显式域名，避免失败的部署污染本地记录。
    if (domain) await rememberDomain(app, domain);

    await remote('提交发布', `
${guard}
[ "$(docker inspect -f '{{.State.Running}} {{.Image}}' "${id}")" = "true ${remoteImageId}" ]
${write(release + '/committed', new Date().toISOString())}
mv "${release}/current" "${dir}/releases/current"
rm -f "${candidate}"
`);
    try {
      await updateHosts(hosts => {
        const entry = Object.values(hosts).find(item => item.ip === host);
        if (!entry) return;
        entry.projects = Array.isArray(entry.projects) ? entry.projects : [];
        const existing = entry.projects.find(item => item.app === app);
        if (existing) Object.assign(existing, { domain, imageId });
        else entry.projects.push({ app, domain, imageId });
      });
    } catch {
      result.warnings.push('主机清单里的项目记录没有更新。');
    }
    try {
      await mkdir('.p7deploy', { recursive: true });
      const state = '.p7deploy/state-' + ts + '.tmp';
      await writeFile(state, JSON.stringify({ app, host, domain, current: { image_id: imageId, tag: image, ts } }) + '\n',
        { flag: 'wx' });
      await rename(state, '.p7deploy/state.json');
    } catch {
      result.warnings.push('项目发布状态没有更新。');
    }
    result.ready = true;
    if (!flags.json) {
      process.stdout.write(domain ? `验收通过：可以访问 https://${domain}\n`
        : `验收通过：目标机内可以访问 http://${checks.get('IP')}:8080\n`);
    }
  } catch (error) {
    if (cleanupCandidate) {
      await cleanupCandidate().catch(() => {
        const warning = '候选标记清理失败。' + candidateHint(result);
        result.warnings.push(warning);
        progress(warning);
      });
    }
    process.exitCode = error.exitCode || 3;
    result.error = { message: error.message };
    progress(error.message);
  }
  if (flags.json) process.stdout.write(JSON.stringify(result) + '\n');
}

// 实现说明
// 远端通过 docker ps 和 image inspect 预检，用 docker load 接收归档，再打唯一发布 tag。
// mkdir、cp、mv 落盘候选与恢复文件，flock 保护写入，Compose up 强制重建并返回容器 ID。
// DNS 在本地调用阿里云 API，远端在发布目录写意图并用 mv 提交 dns.json。
// 站点用临时文件替换，docker exec 执行 Caddy validate 和 reload，失败恢复旧文件。
// 容器验收用 docker inspect 和 docker exec curl，无域名时从目标机探测容器 IP。
// DNS 与 HTTPS 在本地轮询，最终在远端用 mv 提交 current。
// 真机核对 SSH 和镜像流、Compose 兼容性、容器内 curl、Caddy 挂载与热重载、
// 阿里云 DNS 权限与传播、外网证书与深路由响应，以及部署中断后的恢复。

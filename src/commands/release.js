import { Resolver } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { candidateCheck, candidateHint, containerProbe, deepRouteOption, poll, probeHttps, resolveDoh, sameIP } from './deploy.js';
import { loadCredentials } from '../credentials.js';
import { forgetDomain } from '../domains.js';
import { readHosts, updateHosts } from '../hosts.js';
import { local } from '../image.js';
import { runScript } from '../ssh.js';

const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const appName = /^[a-z0-9-]{2,40}$/;

function fail(message, exitCode = 3) {
  throw Object.assign(new Error(message), { exitCode });
}

function options(flags, localOnly) {
  const { host, app, user = 'root', key = '~/.ssh/p7deploy_ed25519' } = flags;
  if ((!localOnly || app !== undefined) && (typeof app !== 'string' || !appName.test(app))) {
    fail('--app 必须为 2–40 个小写字母、数字或连字符。', 2);
  }
  if (!localOnly && (typeof host !== 'string' || !isIP(host) || host.includes('%'))) fail('--host 必须提供目标机 IP。', 2);
  if (typeof user !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(user)) fail('--user 无效。', 2);
  if (typeof key !== 'string' || !key) fail('--key 缺少路径。', 2);
  return { host, app, user, key: key.startsWith('~/') ? join(homedir(), key.slice(2)) : key };
}

function approvePrune(flags, result, plan, snapshot) {
  if (flags.apply !== true) return;
  const token = createHash('sha256').update(JSON.stringify([plan, snapshot])).digest('hex');
  if (flags['approve-plan'] !== token) {
    result.plan = { ...plan, token };
    fail('请核对清理计划后使用 --apply --approve-plan ' + token + ' 执行。', 2);
  }
}

async function pruneLocal(app, keep, flags, result) {
  const list = await local('docker', ['image', 'ls', '--no-trunc', '--format', '{{json .}}']);
  const groups = new Map();
  const metadata = new Map();
  for (const line of list.split('\n').filter(Boolean)) {
    const { Repository: repository, Tag: tag, ID: imageId } = JSON.parse(line);
    if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) continue;
    if (!metadata.has(imageId)) {
      metadata.set(imageId, JSON.parse(await local('docker', ['image', 'inspect', '-f', '{{json .}}', imageId])));
    }
    const info = metadata.get(imageId);
    const owner = info.Config?.Labels?.['p7deploy.app'];
    if (typeof owner !== 'string' || !appName.test(owner) || (app && app !== owner)) continue;
    const ref = tag === '<none>' || repository === '<none>' ? imageId : repository + ':' + tag;
    if (!groups.has(owner)) groups.set(owner, new Map());
    const images = groups.get(owner);
    if (!images.has(imageId)) images.set(imageId, { created: info.Created, refs: new Set() });
    images.get(imageId).refs.add(ref);
  }
  const containers = await local('docker', ['ps', '-aq']);
  const protectedIds = new Set();
  const state = await readFile('.p7deploy/state.json', 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (state?.current?.image_id) protectedIds.add(state.current.image_id);
  for (const host of Object.values(await readHosts())) {
    for (const project of host.projects ?? []) {
      if (project.imageId) protectedIds.add(project.imageId);
    }
  }
  for (const id of containers.split('\n').filter(Boolean)) {
    protectedIds.add(await local('docker', ['inspect', '-f', '{{.Image}}', id]));
  }
  result.images = [...groups.values()].flatMap(items =>
    [...items].sort(([aId, a], [bId, b]) => b.created.localeCompare(a.created) || aId.localeCompare(bId))
      .slice(keep).filter(([id]) => !protectedIds.has(id))
      .flatMap(([imageId, item]) => [...item.refs].sort().map(ref => ({ ref, imageId }))));
  result.buildCache = '计划清理 buildx 缓存';
  approvePrune(flags, result, { command: 'prune --local', account: userInfo().username,
    resources: { images: result.images, buildCache: result.buildCache },
    impact: '删除本地镜像和未使用的构建缓存。', estimatedCost: 0 });
  if (flags.apply !== true) return;

  result.removed = [];
  for (const { ref, imageId } of result.images) {
    try {
      const id = await local('docker', ['image', 'inspect', '-f', '{{.Id}}', ref]);
      const containers = await local('docker', ['ps', '-aq', '--filter', 'ancestor=' + imageId]);
      if (id !== imageId || containers) {
        result.warnings.push(ref + ' 已变化或被容器占用，已跳过。');
        continue;
      }
      await local('docker', ['image', 'rm', ref]);
      result.removed.push(ref);
    } catch {
      result.warnings.push(ref + ' 删除失败，已跳过。');
    }
  }
  try {
    await local('docker', ['buildx', 'version']);
  } catch {
    result.buildCache = 'buildx 不可用，已跳过。';
    return;
  }
  result.buildCache = await local('docker', ['buildx', 'prune', '-f'], 600_000);
}

const common = String.raw`
export LC_ALL=C
dir="/srv/$app"
releases="$dir/releases"
meta=/srv/.p7deploy
site="/etc/caddy/sites/$app.caddy"
pending="$meta/purge-$app.dns.json"
backup="$meta/purge-$app.site"
project=$app
[[ "$app" != -* ]] || project="p7_$app"
step=30
trap 'exit "$step"' ERR
lock() {
  step=31
  mkdir -p "$meta"
  exec 9>>"$meta/lock"
  flock -x 9
}
atomic_copy() {
  local tmp
  tmp=$(mktemp "$2.XXXXXXXX")
  cp -p -- "$1" "$tmp"
  mv -fT -- "$tmp" "$2"
}
` + candidateCheck + String.raw`
snapshot() {
  step=30
  [ ! -L "$dir" ] && [ ! -L "$releases" ] || exit 30
  check_candidate "$releases/candidate" || exit 32
  current=
  if [ -e "$releases/current" ]; then
    current=$(cat "$releases/current")
    [[ "$current" =~ ^[0-9]{8}t[0-9]{9}z-[0-9a-f]{8}$ ]] && [ -d "$releases/$current" ] && [ ! -L "$releases/$current" ] || exit 30
    if [ ! -f "$releases/$current/committed" ]; then
      date -u +%FT%TZ > "$releases/$current/committed"
    fi
  fi
  previous=
  versions=()
  shopt -s nullglob
  for path in "$releases"/*; do
    version=$(basename "$path")
    if [ -d "$path" ] && [ ! -L "$path" ] && [[ "$version" =~ ^[0-9]{8}t[0-9]{9}z-[0-9a-f]{8}$ ]]; then
      versions+=("$version")
      if [[ -n "$current" && "$version" < "$current" && -f "$path/committed" ]]; then previous=$version; fi
    fi
  done
}
inspect_app() {
  step=30
  project_ids=$(docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$project")
  named_ids=$(docker ps -aq --no-trunc --filter "name=^/$app$")
  ids=$(printf '%s\n' "$project_ids" "$named_ids" | sed '/^$/d' | sort -u)
  containers=
  if [ -n "$ids" ]; then
    containers=$(docker inspect --type container -f '{{.Id}} {{.State.Status}} {{.Image}}' $ids | sort)
  fi
  [ ! -L "$site" ] && [ ! -L "$backup" ] && [ ! -L "$pending" ] || exit 30
  dns=
  if [ -e "$pending" ]; then
    [ ! -e "$dir/dns.json" ] || cmp -s "$pending" "$dir/dns.json" || exit 30
    dns=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])), separators=(",", ":")))' "$pending")
  elif [ -e "$dir/dns.json" ]; then
    dns=$(python3 -c 'import json,sys; print(json.dumps(json.load(open(sys.argv[1])), separators=(",", ":")))' "$dir/dns.json")
  fi
  fingerprint=$({
    printf '%s\n' "$current" "$previous" "$containers" "$dns" "${'$'}{versions[@]}"
    for path in "$site" "$backup" "$meta/host.json" "$dir/docker-compose.yml" \
      "$releases/$previous/docker-compose.yml" "$releases/$previous/image_id" "$releases/$previous/site.caddy"; do
      if [ -e "$path" ]; then sha256sum -- "$path"; fi
    done
    for path in "$dir/data" "$dir/logs"; do
      if [ -e "$path" ]; then stat -c '%n %i %y' -- "$path"; fi
    done
  } | sha256sum)
}
compose_command() {
  if docker compose version >/dev/null 2>&1; then compose=(docker compose)
  else compose=(docker-compose); fi
  compose+=(-p "$project" -f "$dir/docker-compose.yml")
}
caddy() {
  docker exec p7-caddy caddy "$1" --config /etc/caddy/Caddyfile >/dev/null
}
`;

const report = String.raw`
snapshot
inspect_app
printf 'CURRENT=%s\nPREVIOUS=%s\nDNS=%s\nSNAPSHOT=%s\n' "$current" "$previous" "$dns" "$fingerprint"
printf 'CONTAINERS=%s\n' "$(tr '\n' ';' <<< "$containers")"
`;

const rollbackScript = String.raw`
step=34
[ ! -e "$pending" ] && [ ! -e "$backup" ]
release="$releases/$previous"
domain=
if [ -f "$release/site.caddy" ]; then
  domain=$(awk 'NR == 2 && NF == 2 && $2 == "{" {print $1}' "$release/site.caddy")
  [[ "$domain" =~ ^[a-z0-9-]+([.][a-z0-9-]+)+$ ]]
fi
expected=$(cat "$release/image_id")
[[ "$expected" =~ ^sha256:[0-9a-f]{64}$ ]]
tag="$app:rel-$previous"
[ "$(docker image inspect -f '{{.Id}}' "$tag")" = "$expected" ]
# 使用发布包内的唯一 tag，确认 Compose 禁止拉取。
grep -Fxq "    image: $tag" "$release/docker-compose.yml"
grep -Fxq '    pull_policy: never' "$release/docker-compose.yml"
compose_command
if [ "${'$'}{compose[0]}" = docker-compose ]; then docker-compose version >/dev/null; fi
atomic_copy "$release/docker-compose.yml" "$dir/docker-compose.yml"
step=35
"${'$'}{compose[@]}" up -d --force-recreate >&2
step=36
if [ -f "$release/site.caddy" ] || [ -e "$site" ]; then
  old=$(mktemp "$meta/rollback-site.XXXXXXXX")
  trap 'rm -f -- "$old"' EXIT
  had_site=no
  if [ -f "$site" ]; then cp -p -- "$site" "$old"; had_site=yes; fi
  if [ -f "$release/site.caddy" ]; then atomic_copy "$release/site.caddy" "$site"
  else rm -f -- "$site"; fi
  if ! caddy validate || ! caddy reload; then
    step=37
    if [ "$had_site" = yes ]; then atomic_copy "$old" "$site"
    else rm -f -- "$site"; fi
    exit 36
  fi
fi
step=38
id=$("${'$'}{compose[@]}" ps -q "$app")
[ "$(docker inspect -f '{{.State.Running}} {{.Image}}' "$id")" = "true $expected" ]
${containerProbe}
code=$(wait_probe /)
[[ "$code" =~ ^[23][0-9]{2}$ ]] || exit 47
if [ -n "$deep_route" ]; then
  code=$(wait_probe "$deep_route")
  [[ "$code" =~ ^[23][0-9]{2}$ ]] || exit 48
fi
step=39
tmp=$(mktemp "$releases/.current.XXXXXXXX")
printf '%s\n' "$previous" > "$tmp"
mv -fT -- "$tmp" "$releases/current"
printf 'DOMAIN=%s\n' "$domain"
printf 'DONE=yes\n'
`;

const purgeScript = String.raw`
step=40
if [ -n "$dns" ] && [ ! -e "$pending" ]; then atomic_copy "$dir/dns.json" "$pending"; fi
step=41
if [ -f "$dir/docker-compose.yml" ] && [ -n "$project_ids" ]; then
  compose_command
  if [ "${'$'}{compose[0]}" != docker-compose ] || command -v docker-compose >/dev/null; then
    "${'$'}{compose[@]}" down --remove-orphans >&2
  fi
fi
inspect_app
step=41
for id in $ids; do
  state=$(docker inspect -f '{{.State.Status}}' "$id")
  if [ "$state" = paused ]; then docker unpause "$id" >&2; fi
  case "$state" in
    running|paused|restarting) docker stop "$id" >&2 ;;
  esac
  docker rm "$id" >&2
done
step=42
if [ -e "$site" ]; then atomic_copy "$site" "$backup"; rm -- "$site"; fi
if [ -e "$backup" ]; then
  if ! caddy validate || ! caddy reload; then
    step=43
    atomic_copy "$backup" "$site"
    exit 42
  fi
  rm -- "$backup"
fi
step=44
rm -rf -- "$dir/data" "$dir/logs" "$releases"
rm -f -- "$dir/docker-compose.yml" "$dir/dns.json" "$dir/owner.json"
if [ -d "$dir" ] && [ -z "$(ls -A -- "$dir")" ]; then rmdir -- "$dir"; fi
printf 'DONE=yes\n'
`;

const purgeFinish = String.raw`
step=45
[ ! -e "$releases" ] && [ ! -e "$dir/docker-compose.yml" ] && [ ! -e "$dir/dns.json" ] || exit 33
python3 - "$meta/host.json" "$app" <<'PY'
import json
import os
import sys
import tempfile

path, app = sys.argv[1:]
if not os.path.exists(path):
    sys.exit(0)
with open(path) as source:
    host = json.load(source)
if host.get("marker") != "p7deploy":
    raise ValueError("host marker")
projects = host.get("projects", [])
remaining = [project for project in projects if project.get("app") != app]
if remaining == projects:
    sys.exit(0)
host["projects"] = remaining
fd, temporary = tempfile.mkstemp(dir=os.path.dirname(path))
try:
    with os.fdopen(fd, "w") as output:
        json.dump(host, output, ensure_ascii=False, indent=2)
        output.write("\n")
    os.replace(temporary, path)
finally:
    if os.path.exists(temporary):
        os.unlink(temporary)
PY
rm -f -- "$pending"
printf 'DONE=yes\n'
`;

const pruneHostScript = String.raw`
step=46
retained=$current
deleting=
protected=
for ((i=${'$'}{#versions[@]}-1; i>=0; i--)); do
  version=${'$'}{versions[i]}
  if [[ "$version" < "$current" ]] && [ -f "$releases/$version/committed" ] && [ "$keep" -gt 0 ]; then
    retained=$(printf '%s\n%s' "$retained" "$version")
    keep=$((keep-1))
  fi
  if ! grep -Fxq "$version" <<< "$retained"; then
    deleting=$(printf '%s\n%s' "$deleting" "$releases/$version/image_id")
  fi
done
for manifest in /srv/*/releases/*/image_id; do
  if grep -Fxq "$manifest" <<< "$deleting"; then continue; fi
  image=$(cat "$manifest")
  [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
  protected=$(printf '%s\n%s' "$protected" "$image")
done
images=$(docker image ls --all --no-trunc --format '{{.ID}}' | sort -u)
for version in "${'$'}{versions[@]}"; do
  if grep -Fxq "$version" <<< "$retained"; then continue; fi
  image=
  if [ -f "$releases/$version/image_id" ]; then
    image=$(cat "$releases/$version/image_id")
    [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
  else
    [ ! -f "$releases/$version/committed" ]
  fi
  field=$(tr 'a-z-' 'A-Z_' <<< "$version")
  printf 'RELEASE_%s=%s %s\n' "$field" "$version" "$image"
  [ "$apply" = yes ] || continue
  if [ -n "$image" ] && grep -Fxq "$image" <<< "$images"; then
    tag="$app:rel-$version"
    tags=$(docker image inspect -f '{{range .RepoTags}}{{println .}}{{end}}' "$image")
    removal=
    if grep -Fxq "$tag" <<< "$tags"; then
      if [ "$tags" != "$tag" ] || ! grep -Fxq "$image" <<< "$protected"; then removal=$tag; fi
    elif [ -z "$tags" ] && ! grep -Fxq "$image" <<< "$protected"; then
      removal=$image
    fi
    if [ -n "$removal" ]; then
      if ! docker image rm "$removal" >&2; then
        printf 'SKIP_%s=%s\n' "$field" "$version"
        continue
      fi
      images=$(docker image ls --all --no-trunc --format '{{.ID}}' | sort -u)
    fi
  fi
  rm -rf -- "$releases/$version"
  printf 'REMOVED_%s=%s\n' "$field" "$version"
done
printf 'DONE=yes\n'
`;

const steps = {
  30: '读取并核对远端状态', 31: '获取主机锁', 32: '检查未提交的候选发布',
  33: '复核计划快照', 34: '核对镜像及应用 Compose 文件', 35: '重建容器',
  36: '应用并校验 Caddy 站点（失败时尝试恢复片段）', 37: '恢复 Caddy 片段',
  38: '核对容器运行状态和镜像', 39: '提交 current',
  40: '保存待清理 DNS 记录', 41: '停止并移除容器',
  42: '撤除站点、校验及重载 Caddy（容器步骤已完成）', 43: '恢复站点片段（容器步骤已完成）',
  44: '删除应用文件（容器与站点步骤已完成）', 45: '更新远端主机清单（应用文件及 DNS 步骤已完成）',
  46: '核对并清理发布清单', 47: '检查容器首页 /', 48: '检查容器深路由'
};

async function dnsClient(dns, warnings) {
  if (!dns?.recordId) return null;
  if (dns.created !== true) {
    warnings.push('这条解析不是本工具创建的，保留。');
    return null;
  }
  if (typeof dns.domain !== 'string' || typeof dns.rr !== 'string' || typeof dns.value !== 'string') {
    fail('DNS 清单不完整，需核对后重试。', 2);
  }
  const zone = dns.rr === '@' ? dns.domain : dns.domain.startsWith(dns.rr + '.')
    ? dns.domain.slice(dns.rr.length + 1) : null;
  if (!zone) fail('DNS 清单中的域名与 RR 不一致。', 2);
  const credentials = await loadCredentials();
  if (!credentials) fail('清理 DNS 需要阿里云凭据，请先执行 auth。', 2);
  const { accountId } = await import('./host-new.js');
  const { createClients, buildRequest, dnsPkg } = await import('../providers/aliyun/client.js');
  let account;
  try {
    account = await accountId(credentials);
  } catch {
    fail('无法核对阿里云账号。');
  }
  if (!account) fail('未取得阿里云账号。');
  const client = createClients(credentials, 'cn-shanghai').dns;
  const call = async (name, params) => {
    const method = name[0].toLowerCase() + name.slice(1);
    return (await client[method](buildRequest(dnsPkg, name, params))).body;
  };
  return {
    account,
    async remove() {
      for (let pageNumber = 1; ; pageNumber += 1) {
        const body = await call('DescribeDomainRecords', {
          domainName: zone, RRKeyWord: dns.rr, searchMode: 'COMBINATION', pageNumber, pageSize: 100
        });
        const rows = body.domainRecords?.record ?? [];
        const record = rows.find(row => String(row.recordId) === String(dns.recordId));
        if (record) {
          if (record.value !== dns.value || record.RR !== dns.rr) warnings.push('DNS 记录内容已变化，已保留。');
          else await call('DeleteDomainRecord', { recordId: dns.recordId });
          return;
        }
        if (rows.length < 100 || pageNumber * 100 >= body.totalCount) return;
      }
    }
  };
}

async function remoteCommand(command, target, flags, keep, result) {
  const deepRoute = command === 'rollback' ? deepRouteOption(flags['deep-route']) : null;
  const remote = async script => {
    try {
      return await runScript(target, 'app=' + quote(target.app) + '\n' + common + script, 180_000);
    } catch (error) {
      const code = error.remoteCode;
      if (command === 'rollback' && code === 48) fail(`步骤失败：检查容器深路由 ${deepRoute}。`);
      if (code === 32) fail(candidateHint(target), 2);
      fail(steps[code] ? '步骤失败：' + steps[code] + '。' : 'SSH 中断或远端响应失败，请核对执行进度。',
        code === 33 ? 2 : code === 37 || code === 43 ? 4 : 3);
    }
  };
  const execute = async script => {
    const fields = await remote(script);
    if (fields.get('DONE') !== 'yes') fail('未收到远端完成标记，请核对执行进度。');
    return fields;
  };
  if (command === 'prune') {
    const prefix = 'lock\nsnapshot\nkeep=' + keep + '\n' + String.raw`
fingerprint=$({
  printf '%s\n' "$current" "${'$'}{versions[@]}"
  for version in "${'$'}{versions[@]}"; do
    for path in "$releases/$version/image_id" "$releases/$version/committed"; do
      if [ -f "$path" ]; then sha256sum -- "$path"; fi
    done
  done
} | sha256sum)
`;
    const preview = await execute(prefix + 'printf "PLAN_SNAPSHOT=%s\\n" "$fingerprint"\napply=no\n' + pruneHostScript);
    const releases = [...preview].filter(([key]) => key.startsWith('RELEASE_'));
    if (releases.length) approvePrune(flags, result, { command: 'prune --host', account: target.user,
      host: target.host, resources: { app: target.app, releases: releases.map(([, value]) => value) },
      impact: '删除超出保留窗口的远端发布记录和对应镜像。', estimatedCost: 0 }, preview.get('PLAN_SNAPSHOT'));
    const fields = flags.apply === true && releases.length ? await execute(prefix +
      '[ "$fingerprint" = ' + quote(preview.get('PLAN_SNAPSHOT')) + ' ] || exit 33\napply=yes\n' +
      pruneHostScript) : preview;
    result.releases = [];
    result.removed = [];
    for (const [key, value] of fields) {
      if (key.startsWith('RELEASE_')) {
        const [release, imageId] = value.split(' ');
        result.releases.push({ release, imageId: imageId || null });
      }
      if (key.startsWith('REMOVED_')) result.removed.push(value);
      if (key.startsWith('SKIP_')) result.warnings.push(value + ' 的镜像删除失败，发布目录已保留。');
    }
    return;
  }

  const fields = await remote('lock\n' + report);
  const snapshot = fields.get('SNAPSHOT');
  if (!snapshot || !fields.has('CURRENT') || !fields.has('PREVIOUS')) fail('远端状态输出不完整。');
  const from = fields.get('CURRENT');
  const to = fields.get('PREVIOUS');
  const containers = (fields.get('CONTAINERS') || '').split(';').filter(Boolean);
  const dns = JSON.parse(fields.get('DNS') || 'null');
  const rollback = command === 'rollback';
  if (rollback && !to) fail('没有更早的成功发布。', 2);
  const cloud = rollback ? null : await dnsClient(dns, result.warnings);
  const active = containers.some(row => / (running|restarting|paused) /.test(row));
  if (!rollback || active || flags['approve-plan'] !== undefined) {
    const { host, app, user } = target;
    const dir = '/srv/' + app;
    const resources = rollback ? { app, containers, from, to, ...(deepRoute ? { deepRoute } : {}) } : {
      app, containers, files: ['docker-compose.yml', 'releases', 'data', 'logs', 'dns.json'].map(name => dir + '/' + name),
      site: '/etc/caddy/sites/' + app + '.caddy', dns,
      projectEntries: ['/srv/.p7deploy/host.json', '~/.p7deploy/hosts.json']
    };
    const plan = {
      command: rollback ? 'rollback' : 'rm --purge', host, account: user,
      cloudAccount: cloud?.account ?? null, resources,
      impact: rollback ? '强制重建容器，服务可能短暂中断。' : '撤除服务并永久删除应用数据。',
      estimatedCost: '本次操作预计新增费用为 0。'
    };
    const token = createHash('sha256').update(JSON.stringify([plan, snapshot])).digest('hex');
    if (flags['approve-plan'] !== token) {
      result.plan = { ...plan, token };
      fail('请核对计划后使用 --approve-plan ' + token + ' 执行。', 2);
    }
  }
  const guard = 'lock\nsnapshot\ninspect_app\n[ "$fingerprint" = ' + quote(snapshot) + ' ] || exit 33\n';
  if (rollback) {
    result.from = from;
    result.to = to;
    let domain;
    try {
      const completed = await execute(guard + `deep_route=${quote(deepRoute ?? '')}\n` + rollbackScript);
      result.current = to;
      domain = completed.get('DOMAIN');
    } catch (error) {
      const state = await remote(String.raw`if [ -f "$releases/current" ]; then printf 'CURRENT=%s\n' "$(cat "$releases/current")"; fi`)
        .catch(() => null);
      result.current = state ? state.get('CURRENT') || null : '未确认';
      fail(error.message + ' current 当前指向 ' + (result.current ?? '无') + '。', error.exitCode);
    }
    if (domain) {
      try {
        const type = isIP(target.host) === 6 ? 'AAAA' : 'A';
        const resolver = new Resolver({ timeout: 3000, tries: 1 });
        const dnsReady = await poll(60, async () => {
          const addresses = await resolveDoh(domain, type).catch(() =>
            type === 'AAAA' ? resolver.resolve6(domain) : resolver.resolve4(domain));
          return addresses.some(address => sameIP(address, target.host));
        });
        if (!dnsReady) fail('等待 DNS 解析到目标 IP 超时');
        let check = {};
        await poll(60, async remaining => {
          check = await probeHttps(domain, target.host, Math.min(10_000, remaining));
          return check.ok || check.terminal;
        });
        if (!check.ok) fail(check.error || `HTTPS 状态码 ${check.code || '无响应'}`);
      } catch (error) {
        fail(`已回退到版本 ${to}，但公网检查未通过（${error.message}）`);
      }
      result.message = `回滚完成，公网可访问 https://${domain}`;
    } else {
      result.message = '回滚完成，容器与路由检查通过';
    }
    return;
  }

  await execute(guard + purgeScript);
  result.completed = ['容器', '站点', '应用文件'];
  const cleaned = await remote('lock\n' + report);
  if (!cleaned.get('SNAPSHOT') || cleaned.get('DNS') !== fields.get('DNS') || cleaned.get('CURRENT') ||
      cleaned.get('CONTAINERS')?.replaceAll(';', '')) fail('远端状态有变化，容器、站点与应用文件步骤已完成，请核对 DNS 和清单。', 2);
  try {
    await cloud?.remove();
  } catch {
    fail('DNS 对账或删除失败。容器、站点、应用文件已清理，待清理 DNS 已保存，可重新生成计划。');
  }
  result.completed.push('DNS 对账');
  await execute('lock\nsnapshot\ninspect_app\n[ "$fingerprint" = ' + quote(cleaned.get('SNAPSHOT')) +
    ' ] || exit 33\n' + purgeFinish);
  result.completed.push('远端主机清单');
  const matching = host => host.ip === target.host && host.projects?.some?.(entry => entry.app === target.app);
  try {
    if (Object.values(await readHosts()).some(matching)) {
      await updateHosts(hosts => {
        for (const host of Object.values(hosts).filter(matching)) {
          host.projects = host.projects.filter(entry => entry.app !== target.app);
        }
      });
    }
  } catch {
    fail('本地主机清单更新失败，远端清理已完成。');
  }
  result.completed.push('本地主机清单');
  // 域名记录只在清理全部成功后丢弃：中途失败时用户会重跑同一份计划。
  try {
    await forgetDomain(target.app);
  } catch {
    result.warnings.push('本地域名记录清理失败，下次部署同名应用可能复用旧域名。');
  }
}

export async function run({ flags, positional, head }) {
  const result = { command: head, warnings: [] };
  try {
    if (head === 'rm' && flags.purge !== true) fail('请使用 rm --purge 删除应用。', 2);
    if (positional.length) fail('存在多余的位置参数。', 2);
    const localOnly = head === 'prune' && flags.local === true;
    if (localOnly && flags.host !== undefined) fail('请单独使用 prune --local 或 prune --host <IP>。', 2);
    const rawKeep = flags.keep ?? '2';
    const keep = Number(rawKeep);
    if (head === 'prune' && (typeof rawKeep !== 'string' || !/^\d+$/.test(rawKeep) ||
        !Number.isSafeInteger(keep))) fail('--keep 必须为非负整数。', 2);
    const target = options(flags, localOnly);
    result.app = target.app ?? null;
    if (head === 'prune') result.apply = flags.apply === true;
    if (localOnly) await pruneLocal(target.app, keep, flags, result);
    else await remoteCommand(head, target, flags, keep, result);
    result.ok = true;
  } catch (error) {
    process.exitCode = error.exitCode || 3;
    result.ok = false;
    result.error = { message: error.message };
  }
  const output = JSON.stringify(result, null, flags.json ? 0 : 2) + '\n';
  (flags.json || result.ok ? process.stdout : process.stderr).write(output);
}

// 实现说明
// rollback 从 current 找前一版，运行中先审批。主机锁内复核快照，验收通过后原子更新 current。
// purge 先保存 DNS 删除依据，再移除容器、撤站及删数据。对账 DNS 后更新两份主机清单。
// prune --local 按 p7deploy.app label 认领，跳过占用镜像，另清理 buildx 缓存。
// prune --host 按发布清单保留 current 和历史窗口，保护其他发布引用的镜像。
// 清理默认预览，执行时使用非强制删除。中断后可重做清理并重新生成批准计划。
// 真机核对 Compose 和 Caddy 行为、探测工具、Docker 镜像引用，以及 DNS 权限和记录对账。

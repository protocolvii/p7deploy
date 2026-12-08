const PROVIDERS = ['aliyun'];

const COMMANDS = [
  ['auth', '保存云厂商凭据（交互输入，不落 shell history）'],
  ['scan', '只读侦察：域名 / 主机 / 网络 / 安全组 / keypair'],
  ['host new', '新建主机（先出 plan，--approve-plan 确认后执行）'],
  ['host ls', '列出已知主机'],
  ['host rm <name|id>', '删除主机（--stopped 保盘 / --released 释放）'],
  ['bootstrap', '检查目标机，确认计划后初始化 Docker、网络和 Caddy'],
  ['deploy', '上传镜像 + 起容器 + 配站点 + 验收'],
  ['status', '查看主机或应用的当前状态'],
  ['rollback', '回到上一个已提交的发布'],
  ['stop', '暂停运行'],
  ['start', '恢复运行'],
  ['down', '撤站点、停容器，保留可恢复清单与 data'],
  ['rm --purge', '移除部署并删除 data、站点、自建 DNS'],
  ['prune --local', '清理本地镜像与构建缓存'],
  ['prune --host', '清理目标机上超出保留数的镜像']
];

const IMPLEMENTED = {
  auth: './commands/auth.js',
  scan: './commands/scan.js',
  bootstrap: './commands/bootstrap.js',
  deploy: './commands/deploy.js',
  status: './commands/lifecycle.js',
  stop: './commands/lifecycle.js',
  start: './commands/lifecycle.js',
  down: './commands/lifecycle.js',
  rollback: './commands/release.js',
  rm: './commands/release.js',
  prune: './commands/release.js'
};

const PARAMS = {
  auth: ['--provider <aliyun>', '（AccessKey 交互输入，不接受命令行参数）'],
  scan: ['--region <id>', '--json'],
  'host new': ['--region <id>', '--zone <id>', '--name <name>', '--spec small|medium|large', '--bootstrap', '--approve-plan <token>', '--yes', '--json'],
  'host ls': ['--json'],
  'host rm': ['<name|id>', '--stopped', '--released', '--force', '--yes', '--approve-plan <token>', '--json'],
  bootstrap: ['--host <ip>', '--user <name>', '--key <path>', '--mirror <url 或 prefix:url>', '--approve-plan <token>', '--json'],
  deploy: ['--host <ip>', '--image <ref> | --build', '--dockerfile <path>', '--context <dir>', '--tag <tag>', '--env <name>', '--build-timeout <seconds>', '--app <name>', '--domain <fqdn>', '--base-domain <zone>',
    '--no-dns', '--deep-route <path>', '--approve-plan <token>', '--forget-candidate', '--force', '--json'],
  status: ['--host <ip>', '[--app <name>]', '--json'],
  rollback: ['--host <ip>', '--app <name>', '--deep-route <path>', '--approve-plan <token>', '--json'],
  stop: ['--host <ip>', '--app <name>', '--approve-plan <token>', '--json'],
  start: ['--host <ip>', '--app <name>', '--json'],
  down: ['--host <ip>', '--app <name>', '--approve-plan <token>', '--json'],
  'rm --purge': ['--host <ip>', '--app <name>', '--purge', '--approve-plan <token>', '--json'],
  'prune --local': ['--apply', '--approve-plan <token>', '--keep <n>', '--json'],
  'prune --host': ['--host <ip>', '--app <name>', '--apply', '--approve-plan <token>', '--keep <n>', '--json']
};

function help() {
  const width = Math.max(...COMMANDS.map(([name]) => name.length)) + 2;
  const lines = [
    'p7deploy — 把已构建的镜像发布到云主机并上线',
    '',
    '用法：p7deploy <命令> [选项]',
    '',
    '命令：',
    ...COMMANDS.map(([name, desc]) => `  ${name.padEnd(width)}${desc}`),
    '',
    `云厂商：--provider <${PROVIDERS.join('|')}>（默认 aliyun）`,
    '',
    '每条命令的参数：p7deploy <命令> --help',
    '',
    '输出约定：stdout 只出结果，进度走 stderr；--json 给结构化输出。',
    '退出码：0 成功 / 2 需用户操作 / 3 可重试失败 / 4 需要人工恢复。'
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function commandHelp(name) {
  const params = PARAMS[name];
  if (!params) {
    process.stderr.write(`未知命令：${name}\n运行 p7deploy --help 查看可用命令。\n`);
    process.exit(2);
  }
  const width = Math.max(...params.map(param => param.length)) + 2;
  const lines = [
    `p7deploy ${name}`,
    '',
    '参数：',
    ...params.map(param => `  ${param.padEnd(width)}`),
    '',
    '通用：--provider <aliyun>；--json 输出结构化结果。'
  ];
  process.stdout.write(`${lines.join('\n').replace(/[ \t]+$/gm, '')}\n`);
}

function parse(argv) {
  const flags = Object.create(null);
  const switches = new Set(['json', 'yes', 'stopped', 'released', 'purge', 'local', 'apply', 'forget-candidate', 'force', 'build', 'bootstrap']);
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!switches.has(key) && next && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { flags, positional };
}

export async function cli(argv) {
  if (argv.length === 0) {
    help();
    return;
  }

  const { flags, positional } = parse(argv);
  if (flags.help === true || flags.h === true) {
    const name = positional.join(' ').trim();
    if (!name) {
      help();
    } else if (PARAMS[name]) {
      commandHelp(name);
    } else {
      const base = positional[0];
      // prune 与 rm 用标志区分形态，按传入的标志选对应帮助。
      let candidate;
      if (base === 'prune') candidate = flags.host !== undefined ? 'prune --host' : 'prune --local';
      else if (base === 'rm') candidate = 'rm --purge';
      else candidate = Object.keys(PARAMS).find(key => key === base || key.startsWith(`${base} `));
      commandHelp(candidate || name);
    }
    return;
  }
  const provider = flags.provider || 'aliyun';

  if (!PROVIDERS.includes(provider)) {
    process.stderr.write(`未知云厂商：${provider}（可用：${PROVIDERS.join(', ')}）\n`);
    process.exit(2);
  }

  const [head, ...rest] = positional;
  if (!head) {
    help();
    return;
  }

  const command = head === 'host'
    ? ({ new: './commands/host-new.js', ls: './commands/hosts.js', rm: './commands/hosts.js' })[rest[0]]
    : Object.hasOwn(IMPLEMENTED, head) && IMPLEMENTED[head];
  if (typeof command === 'string' && (head !== 'host' || rest[0] !== 'new' || rest.length === 1)) {
    const module = await import(command);
    await module.run({ flags, positional: rest, head, provider });
    return;
  }

  const known = COMMANDS.some(([name]) => name === positional.join(' ') || name.startsWith(`${head} `));
  if (!known) {
    process.stderr.write(`未知命令：${positional.join(' ')}\n运行 p7deploy --help 查看可用命令。\n`);
    process.exit(2);
  }

  process.stderr.write(`[p7deploy] 命令 ${positional.join(' ')} 尚未实现（provider=${provider}）\n`);
  process.exit(3);
}

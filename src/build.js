import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, lstat, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { local } from './image.js';

const missing = '项目里没有可用的 Dockerfile，也无法识别为静态站点。请添加 Dockerfile，或用 --dockerfile 指定。';
const fail = (message, exitCode = 3) => Object.assign(new Error(message), { exitCode });
const stat = path => lstat(path).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

function execute(command, args, timeout, stage) {
  process.stderr.write(stage + '\n');
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: ['ignore', 2, 2] });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
          if (error.code !== 'ESRCH') child.kill('SIGKILL');
        }
      }
    }, timeout);
    child.once('error', error => {
      clearTimeout(timer);
      reject(fail(stage + '失败：' + error.message));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (!expired && code === 0) resolve();
      else reject(fail(stage + (expired ? '超时。' : '失败。')));
    });
  });
}

async function inputs(flags) {
  if (flags.dockerfile !== undefined) {
    const path = flags.dockerfile;
    if (typeof path !== 'string' || !(await stat(await realpath(path).catch(() => path)))?.isFile()) {
      throw fail('--dockerfile 必须指向存在的文件。', 2);
    }
    const dockerfile = resolve(path);
    return { dockerfile, context: flags.context ? resolve(flags.context) : dirname(dockerfile) };
  }
  for (const path of ['Dockerfile', 'build/Dockerfile']) {
    if (await stat(path)) {
      const dockerfile = resolve(path);
      return { dockerfile, context: flags.context ? resolve(flags.context) : dirname(dockerfile) };
    }
  }
  const pkg = JSON.parse(await readFile('package.json', 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  }));
  if (typeof pkg.scripts?.build !== 'string' || !pkg.scripts.build.trim()) throw fail(missing, 2);
  const configured = [];
  for (const ext of ['js', 'mjs', 'ts']) {
    const raw = await readFile('vite.config.' + ext, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const source = raw.replace(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
      token => token.startsWith('/') ? ' ' : token);
    // 只识别对象里的字符串字面量，避免执行项目配置来推断目录。
    const tokens = source.match(/(['"`])(?:\\.|(?!\1)[\s\S])*?\1|[\w$]+|[^\s]/g) ?? [];
    const stack = [];
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const key = token.replace(/^['"]|['"]$/g, '');
      if (token === '{') {
        stack.push(tokens[index - 1] === ':' ? tokens[index - 2]?.replace(/^['"]|['"]$/g, '') : null);
      } else if (token === '}') {
        stack.pop();
      } else if (key === 'outDir' && tokens[index + 1] === ':') {
        const value = tokens[index + 2];
        if (stack.at(-1) !== 'build' || !/^(['"])[^'"\\]+\1$/.test(value ?? '') ||
            ![',', '}'].includes(tokens[index + 3])) {
          throw fail('产物校验失败：无法确定 Vite outDir，请用 --dockerfile 指定。', 2);
        }
        configured.push(value.slice(1, -1));
      }
    }
  }
  if (configured.length > 1) throw fail('产物校验失败：有多个 Vite outDir，请用 --dockerfile 指定。', 2);
  const output = configured[0];
  if (output && (isAbsolute(output) || win32.isAbsolute(output) || output.includes('\\') ||
      output.split('/').includes('..') || resolve(output) === process.cwd())) {
    throw fail('产物校验失败：outDir 必须是项目内的相对子目录，请用 --dockerfile 指定。', 2);
  }
  return { output };
}

async function artifacts(output) {
  const candidates = output ? [output] : [];
  if (!output) {
    for (const path of ['dist', 'build']) {
      if ((await stat(join(path, 'index.html')))?.isFile()) candidates.push(path);
    }
  }
  if (candidates.length !== 1) throw fail('产物校验失败：需要唯一的静态输出目录，请用 --dockerfile 指定。');
  const [path] = candidates;
  if (!(await stat(path))?.isDirectory() || await realpath(path) !== resolve(await realpath('.'), path) ||
      !(await stat(join(path, 'index.html')))?.isFile() || !(await stat(join(path, 'index.html'))).size) {
    throw fail('产物校验失败：' + path + ' 缺少有效的 index.html，请用 --dockerfile 指定。');
  }
  async function hasResource(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (entry.isDirectory() && await hasResource(join(dir, entry.name))) return true;
      if (entry.isFile() && /\.(js|css)$/i.test(entry.name) && (await stat(join(dir, entry.name))).size) return true;
    }
    return false;
  }
  if (!await hasResource(path)) throw fail('产物校验失败：' + path + ' 缺少非空 JS/CSS 资源。');
  return resolve(path);
}

const server = String.raw`
const http = require('node:http');
const { readFile } = require('node:fs/promises');
const { resolve, extname } = require('node:path');
const root = '/app/public';
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
http.createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    let file = resolve(root, '.' + path);
    if (file !== root && !file.startsWith(root + '/')) throw new Error();
    const read = async () => {
      try { return await readFile(file); } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code) || extname(path)) throw error;
        file = root + '/index.html';
        return readFile(file);
      }
    };
    const body = await read();
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(8080, '0.0.0.0');
`;

async function probe(imageId, dockerfile, output) {
  const name = 'p7-probe-' + randomUUID();
  let url = '/';
  try {
    await local('docker', ['run', '--detach', '--name', name, '--pull=never', '--platform', 'linux/amd64',
      '-p', '127.0.0.1::8080', imageId]);
    const port = await local('docker', ['port', name, '8080/tcp']);
    if (!/^127\.0\.0\.1:\d+$/.test(port)) throw new Error('无法确定探测端口');
    const home = new URL('http://' + port + '/');
    const get = async path => {
      const target = new URL(path, home);
      if (target.origin !== home.origin) throw new Error('资源路径必须指向探测容器');
      url = target.href;
      const response = await fetch(target, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
      return { status: response.status, body: Buffer.from(await response.arrayBuffer()) };
    };
    let page;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      page = await get('/').catch(() => null);
      if (page?.status >= 200 && page.status < 400 && page.body.length) break;
      page = null;
      await delay(500);
    }
    if (!page) throw new Error('首页需要返回 2xx/3xx 和非空响应');
    const links = [...page.body.toString().matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)];
    const asset = links.map(match => match[1] ?? match[2] ?? match[3]).find(value => {
      try {
        const target = new URL(value, home);
        return target.origin === home.origin && /\.(js|css)$/i.test(target.pathname);
      } catch { return false; }
    });
    if (!asset) throw new Error('首页未引用本地 JS/CSS');
    const resource = await get(asset);
    if (resource.status !== 200 || !resource.body.length) throw new Error('静态资源需要返回 200 和非空响应');
    if (output) {
      const deep = await get('/__p7_probe__');
      if (deep.status !== 200 || !deep.body.equals(page.body)) throw new Error('SPA 深路由需要返回首页');
      // 生成模板对带扩展名的缺失资源会返回 404；自带 Dockerfile 的服务不做这项要求。
      if ((await get('/__p7_missing__.js')).status !== 404) throw new Error('缺失的静态资源需要返回 404');
    }
  } catch (error) {
    const logs = await new Promise(resolve => {
      execFile('docker', ['logs', '--tail', '30', name], { timeout: 15_000 }, (error, stdout, stderr) => {
        resolve(error ? '无法读取' : (stdout + stderr).trim().split('\n').slice(-30).join('\n'));
      });
    });
    throw fail(`镜像自检失败：${error.message}\n项目目录：${process.cwd()}\n产物目录：${output ?? '由 Dockerfile 管理'}\nDockerfile：${dockerfile}\n失败 URL：${url}\n容器日志（最后 30 行）：\n${logs}`);
  } finally {
    await local('docker', ['rm', '-f', name]).catch(() => {
      process.stderr.write('临时探测容器清理未确认：' + name + '\n');
    });
  }
}

export async function buildImage(app, flags) {
  const timeout = Number(flags['build-timeout'] ?? '1200') * 1000;
  if (flags['build-timeout'] === true || !Number.isInteger(timeout) || timeout <= 0 || timeout > 2147483647) {
    throw fail('--build-timeout 必须提供有效的超时秒数。', 2);
  }
  const env = flags.env ?? 'prod';
  if (typeof env !== 'string' || !/^[a-z]+$/.test(env)) throw fail('--env 必须为小写英文字母。', 2);
  const sha = await local('git', ['rev-parse', '--short=8', 'HEAD']).catch(() => Date.now().toString());
  const custom = flags.tag;
  const tag = custom === undefined ? app + ':' + env + '-' + sha
    : typeof custom === 'string' && !custom.includes(':') ? app + ':' + custom : custom;
  if (typeof tag !== 'string' || !/^[a-z0-9][a-z0-9._/-]*:[\w][\w.-]{0,127}$/.test(tag)) {
    throw fail('--tag 必须是合法的 Docker tag 或带 tag 的镜像引用。', 2);
  }
  let { dockerfile, context, output } = await inputs(flags);
  let temp;
  try {
    if (!dockerfile) {
      const manager = await stat('pnpm-lock.yaml') ? 'pnpm' : await stat('yarn.lock') ? 'yarn' : 'npm';
      const install = manager === 'npm' ? [await stat('package-lock.json') ? 'ci' : 'install']
        : ['install', '--frozen-lockfile'];
      await execute(manager, install, timeout, '依赖安装');
      await execute(manager, manager === 'yarn' ? ['build'] : ['run', 'build'], timeout, '构建脚本');
      output = await artifacts(output);
      temp = await mkdtemp(join(tmpdir(), 'p7deploy-build-'));
      await cp(output, join(temp, 'public'), { recursive: true, filter: async path =>
        path === output || (!/(?:^|\/)(?:\.[^/]+|node_modules)$/.test(path) && !(await stat(path)).isSymbolicLink()) });
      dockerfile = join(temp, 'Dockerfile');
      await writeFile(join(temp, 'server.js'), server);
      await writeFile(dockerfile, 'FROM node:22-alpine\nWORKDIR /app\nCOPY . /app\nEXPOSE 8080\nCMD ["node","server.js"]\n');
    }
    const idDir = await mkdtemp(join(tmpdir(), 'p7deploy-id-'));
    try {
      const iid = join(idDir, 'image-id');
      await execute('docker', ['build', '--platform', 'linux/amd64', '--iidfile', iid, '--label',
        'p7deploy.app=' + app, '-f', dockerfile, '-t', tag, temp ?? context], timeout, 'docker build');
      const builtId = (await readFile(iid, 'utf8')).trim();
      const metadata = await local('docker', ['image', 'inspect', '--format', '{{json .}}', tag])
        .then(JSON.parse).catch(() => { throw fail('docker build 产物校验失败：无法读取本地镜像。'); });
      if (metadata.Id !== builtId || !/^sha256:[a-f0-9]{64}$/.test(metadata.Id) ||
          metadata.Os !== 'linux' || metadata.Architecture !== 'amd64') {
        throw fail('docker build 产物校验失败：需要完整的 linux/amd64 image ID，且 tag 必须指向该 ID。');
      }
      await probe(metadata.Id, dockerfile, output);
      return { tag, metadata };
    } finally {
      await rm(idDir, { recursive: true, force: true });
    }
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true });
  }
}

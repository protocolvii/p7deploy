import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { CRED_DIR } from './credentials.js';

const hostsFile = join(CRED_DIR, 'hosts.json');
const lock = join(CRED_DIR, 'hosts.lock');

export async function readHosts() {
  const hosts = Object.create(null);
  try {
    const parsed = JSON.parse(await readFile(hostsFile, 'utf8'))?.hosts;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [name, host] of Object.entries(parsed)) {
        if (host?.name === name && typeof host.instanceId === 'string' && typeof host.region === 'string') {
          hosts[name] = host;
        }
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return hosts;
}

async function writeHosts(hosts) {
  const temporary = join(CRED_DIR, 'hosts-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify({ hosts }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, hostsFile);
  } finally {
    await rm(temporary, { force: true });
  }
}

const lockFile = join(lock, 'lock.json');
const recovery = join(lock, 'recovery');

function lockError() {
  const quoted = "'" + lock.replaceAll("'", "'\\''") + "'";
  return new Error(`另一个进程正在写主机清单，或上次异常退出留下了锁。确认没有写入进程后，若目录内有残留文件请先移除，再执行 rmdir -- ${quoted}`);
}

async function staleLock(mtimeMs) {
  const expired = Date.now() - mtimeMs > 60_000;
  let metadata;
  try {
    metadata = JSON.parse(await readFile(lockFile, 'utf8'));
  } catch {
    return expired;
  }
  const { pid, startedAt, host } = metadata ?? {};
  if (typeof host !== 'string' || !host || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof startedAt !== 'string' || !Number.isFinite(Date.parse(startedAt))) return expired;
  if (host !== hostname()) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  return false;
}

async function acquireLock() {
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // 创建 recovery 会更新锁目录的 mtime，两次检查均使用认领前的时间。
    const lockStat = await stat(lock).catch(() => null);
    if (!await staleLock(lockStat?.mtimeMs)) throw lockError();
    // 同一时刻只允许一个进程清理残留锁，认领后重查元数据。
    await mkdir(recovery, { mode: 0o700 }).catch(() => { throw lockError(); });
    try {
      if (!await staleLock(lockStat?.mtimeMs)) throw lockError();
      await unlink(lockFile).catch(unlinkError => {
        if (unlinkError.code !== 'ENOENT') throw unlinkError;
      });
    } finally {
      await rmdir(recovery);
    }
    await rmdir(lock);
    await mkdir(lock, { mode: 0o700 }).catch(retryError => {
      if (retryError.code === 'EEXIST') throw lockError();
      throw retryError;
    });
  }
}

export async function updateHosts(update) {
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
  await chmod(CRED_DIR, 0o700);
  await acquireLock();
  const owned = await stat(lock);
  const metadata = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), host: hostname() });
  try {
    await writeFile(lockFile, metadata, { mode: 0o600, flag: 'wx' });
    const hosts = await readHosts();
    await update(hosts);
    await writeHosts(hosts);
  } finally {
    const current = await stat(lock).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (current?.ino === owned.ino && current.dev === owned.dev) {
      const contents = await readFile(lockFile, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (contents === metadata) {
        await unlink(lockFile);
        await rmdir(lock);
      } else if (contents === undefined) {
        await rmdir(lock);
      }
    }
  }
}

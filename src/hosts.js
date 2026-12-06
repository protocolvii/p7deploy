import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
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

export async function updateHosts(update) {
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
  await chmod(CRED_DIR, 0o700);
  await mkdir(lock, { mode: 0o700 });
  try {
    const hosts = await readHosts();
    await update(hosts);
    await writeHosts(hosts);
  } finally {
    await rmdir(lock);
  }
}

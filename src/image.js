import { execFile, spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

export function local(command, args, timeout = 15_000) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout }, (error, stdout) => {
      if (error) reject(new Error(`${command} 执行失败`));
      else resolve(stdout.trim());
    });
  });
}

export async function transferImage(image, { host, user, key }) {
  const save = spawn('docker', ['save', image], { stdio: ['ignore', 'pipe', 'ignore'] });
  const load = spawn('ssh', [
    '-i', key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
    '-o', 'BatchMode=yes', `${user}@${host}`, 'docker', 'load'
  ], { stdio: ['pipe', 'ignore', 'ignore'] });
  const completion = child => new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('传输中断')));
  });
  const timeout = setTimeout(() => {
    save.kill('SIGKILL');
    load.kill('SIGKILL');
  }, 900_000);
  try {
    await Promise.all([completion(save), completion(load), pipeline(save.stdout, load.stdin)]);
  } catch {
    save.kill();
    load.kill();
    throw new Error('镜像传输失败');
  } finally {
    clearTimeout(timeout);
  }
}

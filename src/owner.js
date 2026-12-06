import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CRED_DIR } from './credentials.js';

const file = join(CRED_DIR, 'owner.json');

// 每个本地安装一个稳定标识，用来判断远端应用是否由自己部署。
export async function ensureOwner() {
  try {
    const id = (await readFile(file, 'utf8')).trim();
    if (id) return id;
  } catch {
    // 首次使用，下面生成。
  }
  const id = randomUUID();
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
  await chmod(CRED_DIR, 0o700);
  await writeFile(file, `${id}\n`, { mode: 0o600 });
  return id;
}

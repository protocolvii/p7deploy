import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CRED_DIR = path.join(os.homedir(), '.p7deploy');
export const CRED_FILE = path.join(CRED_DIR, 'credentials.json');

export async function loadCredentials() {
  try {
    const raw = await readFile(CRED_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.accessKeyId && parsed?.accessKeySecret) return { ...parsed, source: 'file' };
  } catch {
    // 没有文件或内容不完整，交给调用方处理
  }
  return null;
}

export async function saveCredentials({ accessKeyId, accessKeySecret, securityToken }) {
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
  const body = { accessKeyId, accessKeySecret };
  if (securityToken) body.securityToken = securityToken;
  await writeFile(CRED_FILE, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  await chmod(CRED_FILE, 0o600);
  return CRED_FILE;
}

export function requireCredentials(credentials) {
  if (credentials) return credentials;
  process.stderr.write(
    [
      '没有可用的阿里云凭据。',
      '请由用户本人运行 p7deploy auth。',
      ''
    ].join('\n')
  );
  process.exit(2);
}

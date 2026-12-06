import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const CRED_DIR = path.join(os.homedir(), '.p7deploy');
export const CRED_FILE = path.join(CRED_DIR, 'credentials.json');

export async function loadCredentials() {
  const { ALIBABA_CLOUD_ACCESS_KEY_ID: id, ALIBABA_CLOUD_ACCESS_KEY_SECRET: secret } = process.env;
  if (id && secret) {
    return { accessKeyId: id, accessKeySecret: secret, securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN, source: 'env' };
  }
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
      '  p7deploy auth   在终端里交互输入 AccessKey（不会回显）',
      '或者设置环境变量 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET。',
      ''
    ].join('\n')
  );
  process.exit(2);
}

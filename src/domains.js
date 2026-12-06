import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { CRED_DIR } from './credentials.js';

const file = join(CRED_DIR, 'domains.json');

export async function readDomains() {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function write(domains) {
  await mkdir(CRED_DIR, { recursive: true, mode: 0o700 });
  await chmod(CRED_DIR, 0o700);
  const temporary = join(CRED_DIR, `domains-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(domains, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function rememberDomain(app, domain) {
  const domains = await readDomains();
  domains[app] = domain;
  await write(domains);
}

export async function forgetDomain(app) {
  const domains = await readDomains();
  if (!(app in domains)) return;
  delete domains[app];
  await write(domains);
}

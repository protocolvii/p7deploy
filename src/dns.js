import { runScript } from './ssh.js';
import { buildRequest, dnsPkg } from './providers/aliyun/client.js';

// 读取远端记录的自建解析信息（/srv/<app>/dns.json，单行 JSON）。
export async function readDnsMeta(target, app) {
  const out = await runScript(target, `
if [ -f /srv/${app}/dns.json ]; then printf 'DNS=%s\\n' "$(cat /srv/${app}/dns.json)"; fi
`);
  const raw = out.get('DNS');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// 撤销一条由本工具创建的解析记录：按登记的 recordId 核对值一致才删。
export async function revokeDns(target, app, dnsClient, expected) {
  const meta = await readDnsMeta(target, app);
  if (expected && JSON.stringify(meta) !== JSON.stringify(expected)) {
    return { removed: false, reason: '解析登记已变化' };
  }
  if (!meta?.recordId) return { removed: false, reason: '没有已登记的解析记录' };
  // 保留登记，以便后续部署仍能识别这条用户解析。
  if (meta.created !== true) return { removed: false, reason: '这条解析不是本工具创建的，保留' };
  const rr = meta.rr;
  // 旧版 dns.json 可能没有 zone 字段，从 domain 和 rr 推导。
  const zone = meta.zone
    || (meta.domain && rr ? (rr === '@' ? meta.domain : meta.domain.slice(rr.length + 1)) : null);
  if (!zone || !rr) return { removed: false, reason: '解析信息不完整' };

  let row;
  try {
    const response = await dnsClient.describeDomainRecords(buildRequest(dnsPkg, 'DescribeDomainRecords', {
      domainName: zone,
      RRKeyWord: rr,
      typeKeyWord: meta.type || 'A',
      searchMode: 'COMBINATION'
    }));
    row = (response.body?.domainRecords?.record || []).find(item => item.recordId === meta.recordId);
  } catch (error) {
    return { removed: false, reason: `查询解析失败：${error.code || error.name}` };
  }

  if (row && String(row.value) !== String(meta.value)) {
    return { removed: false, reason: '记录值已变化，保留现有解析' };
  }

  if (row) {
    try {
      await dnsClient.deleteDomainRecord(buildRequest(dnsPkg, 'DeleteDomainRecord', { recordId: meta.recordId }));
    } catch (error) {
      return { removed: false, reason: `删除解析失败：${error.code || error.name}` };
    }
  }

  try {
    await runScript(target, `rm -f /srv/${app}/dns.json`);
  } catch {
    // 文件删不掉不影响记录已撤销，下次重跑会再对账
  }
  return { removed: true, domain: meta.domain || `${rr}.${zone}` };
}

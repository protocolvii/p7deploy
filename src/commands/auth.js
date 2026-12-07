import { saveCredentials, CRED_FILE } from '../credentials.js';
import { createClients, buildRequest, ecsPkg } from '../providers/aliyun/client.js';

function askHidden(prompt) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('请由用户本人在交互终端运行 p7deploy auth。'));
      return;
    }
    process.stderr.write(prompt);
    const { stdin } = process;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = chunk => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stderr.write('\n');
          resolve(value.trim());
          return;
        }
        if (char === '\u0003') {
          stdin.setRawMode(false);
          process.stderr.write('\n');
          process.exit(2);
        }
        if (char === '\u007f' || char === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += char;
      }
    };
    stdin.on('data', onData);
  });
}

export async function run({ flags, positional }) {
  if (positional.length) {
    process.stderr.write('p7deploy auth 不接受位置参数。\n');
    process.exit(2);
  }

  if (!process.stdin.isTTY) {
    process.stderr.write(
      '请由用户本人在交互终端运行 p7deploy auth。\n'
    );
    process.exit(2);
  }

  const accessKeyId = await askHidden('AccessKey ID（输入不回显）: ');
  const accessKeySecret = await askHidden('AccessKey Secret（输入不回显）: ');
  const securityToken = await askHidden('STS Token（没有就直接回车）: ');

  if (!accessKeyId || !accessKeySecret) {
    process.stderr.write('AK ID 或 Secret 为空，未保存。\n');
    process.exit(2);
  }

  const credentials = { accessKeyId, accessKeySecret, securityToken: securityToken || undefined };
  try {
    const { ecs } = createClients(credentials, 'cn-shanghai');
    await ecs.describeRegions(buildRequest(ecsPkg, 'DescribeRegions', {}));
  } catch (error) {
    const code = String(error?.code ?? '');
    const status = Number(error?.statusCode ?? error?.data?.statusCode);
    let reason = '网络或服务不可达，请检查连通性或稍后重试。';
    if (/^(InvalidAccessKey|MissingAccessKey|Signature|InvalidSecurityToken|MissingSecurityToken|SecurityToken|InvalidToken|ExpiredToken|InvalidAccessToken|AuthFailure)/i.test(code) || status === 401) {
      reason = '凭据被拒绝，请核对 AccessKey 与 STS Token。';
    } else if (/Forbidden|NoPermission|AccessDenied|Unauthorized|NotAuthorized/i.test(code) || status === 403) {
      reason = '权限不足，请核对 DescribeRegions 权限。';
    }
    process.stderr.write(`验证失败：${reason}原有凭据未改动。\n`);
    process.exit(3);
  }
  const file = await saveCredentials(credentials);
  process.stdout.write(`凭据已保存并验证通过：${file}\n`);
}

export const meta = {
  name: 'auth',
  file: CRED_FILE
};

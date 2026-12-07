import { saveCredentials, CRED_FILE } from '../credentials.js';
import { createClients, describeError, buildRequest, ecsPkg } from '../providers/aliyun/client.js';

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

  const file = await saveCredentials({ accessKeyId, accessKeySecret, securityToken: securityToken || undefined });

  try {
    const { ecs } = createClients({ accessKeyId, accessKeySecret, securityToken }, 'cn-shanghai');
    await ecs.describeRegions(buildRequest(ecsPkg, 'DescribeRegions', {}));
    process.stdout.write(`凭据已保存并验证通过：${file}\n`);
  } catch (error) {
    const detail = describeError(error);
    process.stderr.write(`凭据已保存到 ${file}，但调用失败：${detail.code}${detail.hint ? ` — ${detail.hint}` : ''}\n`);
    process.exit(3);
  }
}

export const meta = {
  name: 'auth',
  file: CRED_FILE
};

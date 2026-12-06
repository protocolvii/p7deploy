import { execFile } from 'node:child_process';

export function runScript({ host, user, key }, script, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', [
      '-i', key, '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=10',
      '-o', 'BatchMode=yes', user + '@' + host, 'bash', '-s'
    ], { timeout }, (error, stdout) => {
      if (error) {
        // 不传播包含本地私钥路径和远程输出的原始错误。
        reject(Object.assign(new Error('SSH 远程步骤失败'), {
          remoteCode: error.code,
          timedOut: error.killed
        }));
        return;
      }

      const fields = new Map();
      for (const line of stdout.split(/\r?\n/)) {
        const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
        if (match) fields.set(match[1], match[2]);
      }
      resolve(fields);
    });

    // 提前退出时由 execFile 回调报告 SSH 或远程命令的退出状态。
    child.stdin.on('error', () => {});
    child.stdin.end('set -euo pipefail\n' + script + '\n');
  });
}

// 实现说明
// 每步用 ssh 执行 bash -s，经标准输入发送脚本并读取 KEY=VALUE。
// 真机需验证 SSH 主机指纹、密钥权限、远程退出状态和断线后的重跑。

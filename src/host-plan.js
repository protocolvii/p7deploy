import { createHash } from 'node:crypto';

function normalize(key, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]));
}

export function hostPlanToken(plan) {
  return createHash('sha256').update(JSON.stringify(plan, normalize)).digest('hex').slice(0, 32);
}

export function approveHostPlan(plan, flags, command, lines) {
  const token = hostPlanToken(plan);
  const supplied = flags.yes ? undefined : flags['approve-plan'];
  const approved = supplied === token;
  const nextStep = approved ? undefined : `${command} --approve-plan ${token}`;
  const stream = approved ? process.stderr : process.stdout;
  stream.write((flags.json
    ? JSON.stringify({ ...plan, token, nextStep }, null, 2)
    : [...lines, ...(nextStep ? ['核对计划后运行：', nextStep] : [])].join('\n')) + '\n');
  if (!approved && supplied !== undefined) {
    throw Object.assign(new Error('批准令牌与当前计划不一致，计划可能已变化，请重新查看。'), {
      code: 'PlanMismatch', exitCode: 2
    });
  }
  return approved;
}

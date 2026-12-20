export default async function (input) {
  if (input?.fail) throw new Error('line boom');
  const ms = Number(input?.delayMs || 0);
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  if (typeof input?.data === 'string') {
    return JSON.stringify(input.data);
  }
  const out = { id: input?.id ?? null };
  if (input?.count !== undefined) out.count = input.count;
  return out;
}

export default async function (input = {}, ctx = {}) {
  const mode = input.mode ?? 'read';
  const which = input.which ?? 'payment_key';
  if (mode === 'read_both_and_fail') {
    const k1 = await ctx.secret('payment_key');
    const k2 = await ctx.secret('mail_password');
    const err = new Error(`failed with ${k1} and ${k2}`);
    err.name = `bad.${k1}`;
    err.code = `CODE_${k2}`;
    err.status = 403;
    throw err;
  }
  const value = await ctx.secret(which);
  return { ok: true, value };
}

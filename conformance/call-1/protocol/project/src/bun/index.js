export default async function (input = {}, ctx = {}) {
  const mode = input.mode ?? 'echo';
  const name = input.name ?? 'world';
  const count = input.count ?? 0;

  switch (mode) {
    case 'echo':
      return { ok: true, name, count };
    case 'null_result':
      return undefined;
    case 'non_finite':
      return { n: Number.NaN, inf: Number.POSITIVE_INFINITY, ninf: Number.NEGATIVE_INFINITY, arr: [Number.NaN] };
    case 'noisy':
      console.log('CORE_STDOUT_NOISE');
      return { ok: true, name };
    case 'secret_ok': {
      const val = await ctx.secret('api_key');
      return { ok: true, tail: val.slice(-4) };
    }
    case 'plain_err':
      throw new Error('plain boom');
    case 'flow_err': {
      const err = new Error('no matcha');
      err.name = 'item.unknown';
      err.code = 'NOT_ON_MENU';
      err.status = 404;
      throw err;
    }
    case 'secret_err': {
      const val = await ctx.secret('api_key');
      const err = new Error(`leaked ${val}`);
      err.name = `bad.${val}`;
      err.code = `CODE_${val}`;
      err.status = 403;
      throw err;
    }
    default:
      return { ok: true, name, count };
  }
}

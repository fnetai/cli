export default async function ({ item, qty, unit_price }) {
  if (!Number.isFinite(qty) || qty <= 0) {
    const err = new Error('Quantity must be positive');
    err.name = 'OrderError';
    err.code = 'INVALID_QTY';
    err.status = 400;
    throw err;
  }
  const subtotal = Math.round(qty * unit_price * 100) / 100;
  // In --cli-mode call, stdout is diverted to stderr and prefixed with [<step>] by the caller flow.
  console.log(`quoted ${qty}x ${item} = ${subtotal}`);
  return {
    item,
    qty,
    unit_price,
    subtotal,
    runtime: 'bun',
  };
}

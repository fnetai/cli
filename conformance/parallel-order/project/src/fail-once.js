const seen = new Set();

export default async function ({ run_id }) {
  if (!seen.has(run_id)) {
    seen.add(run_id);
    console.log('A_try1');
    throw new Error('first');
  }
  console.log('A_try2');
  return 'ok';
}

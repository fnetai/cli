// A function that takes time: 300 ms, then says it is done.
export default async function slowWork() {
  await new Promise(done => setTimeout(done, 300));
  return 'done';
}

export default async function () {
  console.log('A_start');
  for (let i = 0; i < 10; i++) {
    await Promise.resolve(i);
  }
  console.log('A_end');
}

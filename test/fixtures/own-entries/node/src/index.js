export default async function greet({ name = 'world' } = {}) {
  return { message: `Hello, ${name}!` };
}

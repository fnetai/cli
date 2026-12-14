export default async ({ name = 'world' } = {}) => {
  return { message: `Hello, ${name}!`, runtime: 'bun' };
};

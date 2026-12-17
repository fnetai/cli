export default async ({ name = 'world' } = {}, context) => {
  const value = await context.secret('api_key');
  return { name, hasSecret: Boolean(value), tail: value.slice(-4) };
};

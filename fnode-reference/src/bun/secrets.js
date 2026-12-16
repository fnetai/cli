export default async ({ name = 'world' } = {}, context) => {
  const s = context?.secret ? context.secret('api_key') : null;
  return { name, hasSecret: Boolean(s) };
};

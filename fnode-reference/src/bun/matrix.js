export default async ({ name = 'world', count = 1, flag = false, user, items, data, fail = false } = {}) => {
  if (fail) throw new Error('The counter has no matcha');
  return {
    name,
    nameType: typeof name,
    count,
    countType: typeof count,
    flag,
    flagType: typeof flag,
    user,
    items,
    data,
    runtime: 'bun',
  };
};

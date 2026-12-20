export default async function (input) {
  return {
    name: input.name,
    count: input.count ?? null,
    role: input.role,
  };
}

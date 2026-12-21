export default async function page({ container, Engine }) {
  const message = await new Engine().run({});
  if (container) container.textContent = message;
  return message;
}

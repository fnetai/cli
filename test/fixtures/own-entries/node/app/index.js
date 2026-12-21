import greet from '../src/index.js';

export default async function page({ container } = {}) {
  const { message } = await greet();
  if (container) container.textContent = message;
  return message;
}

import greet from '../src/index.js';

export default async function program(args) {
  const { message } = await greet(args);
  console.log(message);
}

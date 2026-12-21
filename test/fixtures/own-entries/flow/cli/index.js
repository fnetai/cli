export default async function program(args, { Engine }) {
  console.log(await new Engine().run(args));
}

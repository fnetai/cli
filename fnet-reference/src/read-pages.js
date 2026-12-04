// An async generator: gives one page at a time, each after a short wait,
// the way a paged API or a stream does.
export default async function* readPages({ pages = 3, size = 2 } = {}) {
  for (let page = 1; page <= pages; page++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    yield {
      page,
      items: Array.from({ length: size }, (_, i) => (page - 1) * size + i + 1),
    };
  }
}

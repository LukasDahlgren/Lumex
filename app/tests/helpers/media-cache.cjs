/** A shared media cache for tests. `read` answers whole objects; `stream` serves the same bytes as one record. */
function mediaCache({ size, read, write = () => {}, has = async () => true }) {
  const cache = {
    size, read, write, has,
    stream: async (kind, offset, max, signal) => {
      const data = await cache.read(kind, offset, max, signal); // A test may replace `read` later.
      if (!data) return undefined;
      return { length: data.length, records: (async function* () { yield data; })() };
    },
  };
  return cache;
}

module.exports = { mediaCache };

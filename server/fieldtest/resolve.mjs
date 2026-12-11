// The client is written for Vite, which resolves "../utils/geo" to geo.js; Node needs the
// extension. Lets the field test run the phone's real modules unchanged.
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (e) {
    if (e.code !== "ERR_MODULE_NOT_FOUND" || !/^\.{1,2}\//.test(specifier)) throw e;
    for (const ext of [".js", ".jsx", "/index.js"]) {
      try {
        return await next(specifier + ext, context);
      } catch {
        /* try the next one */
      }
    }
    throw e;
  }
}

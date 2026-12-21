// Cache writes must never create documents or lose a multi-parent update.
export function cacheUpdateOptions({ bypassSchema, updateOptions }, multi = false) {
  return {
    ...(bypassSchema ? { bypassCollection2: true } : {}),
    ...updateOptions,
    multi,
    upsert: false,
  };
}

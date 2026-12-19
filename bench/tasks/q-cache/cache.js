const store = new Map();
export function put(key, value, ttlMs = 1000) {
  store.set(key, { value, expires: Date.now() + ttlMs });
}
export function get(key) {
  const e = store.get(key);
  if (!e) return undefined;
  if (e.expires < Date.now()) { store.delete(key); return undefined; }
  return e.value;
}

export default async function () {
  const out = { getRandomValues: typeof crypto?.getRandomValues, randomUUID: typeof crypto?.randomUUID, subtle: typeof crypto?.subtle };
  if (typeof crypto?.getRandomValues === 'function') {
    const a = new Uint8Array(4); crypto.getRandomValues(a); out.bytes = Array.from(a);
  }
  if (typeof crypto?.randomUUID === 'function') out.uuid = crypto.randomUUID();
  console.log('CRYPTO', JSON.stringify(out));
  return out;
}

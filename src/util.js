// Runs fn over items with at most `limit` concurrent calls; preserves order.
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// Reduces any error to technical, content-free facts (never the raw Gaxios
// error: it carries request headers including the Authorization token).
export function techError(e) {
  const status = e?.response?.status ?? e?.status;
  const data = e?.response?.data;
  const reason =
    data?.error?.errors?.[0]?.reason ??
    data?.error?.status ??
    (typeof data?.error === 'string' ? data.error : undefined) ??
    e?.reason ??
    e?.code;
  // Google's own API error text (e.g. which limit, "Retry after ..."); never message content.
  const apiMessage = typeof data?.error?.message === 'string' ? data.error.message.slice(0, 200) : undefined;
  const base = [status && `HTTP ${status}`, reason].filter(Boolean).join(' ') || 'unknown error';
  return apiMessage ? `${base}: ${apiMessage}` : base;
}

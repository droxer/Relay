// The backend admits one /events or /reports POST per Computer. Share that
// slot across live delivery and replay, without holding it during retry delays.
export function serializeReportUploads(send: typeof fetch): typeof fetch {
  let busy = false;
  const waiting = new Set<() => void>();

  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    if (busy) {
      const turn = Promise.withResolvers<void>();
      const cancel = () => {
        if (waiting.delete(turn.resolve)) turn.reject(signal?.reason);
      };
      waiting.add(turn.resolve);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        await turn.promise;
      } finally {
        signal?.removeEventListener('abort', cancel);
      }
    }
    busy = true;
    try {
      signal?.throwIfAborted();
      return await send(input, init);
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next();
      } else {
        busy = false;
      }
    }
  };
}

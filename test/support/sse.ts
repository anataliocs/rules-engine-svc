/** One parsed `text/event-stream` frame. */
export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Opens a real HTTP SSE connection, reads `count` frames, then disconnects.
 * Exercises Nest's `text/event-stream` framing, which subscribing to the
 * controller's Observable directly does not.
 */
export async function readSseFrames(
  url: string,
  count: number,
  timeoutMs = 10_000,
): Promise<{ contentType: string | null; frames: SseFrame[] }> {
  const abort = new AbortController();
  const signal = AbortSignal.any([
    abort.signal,
    AbortSignal.timeout(timeoutMs),
  ]);
  const res = await fetch(url, {
    headers: { Accept: 'text/event-stream' },
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`SSE ${url} -> ${res.status}`);

  const frames: SseFrame[] = [];
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        frames.push(parseFrame(buffer.slice(0, end)));
        buffer = buffer.slice(end + 2);
        if (frames.length === count) {
          return { contentType: res.headers.get('content-type'), frames };
        }
      }
    }
  } finally {
    abort.abort();
  }
  throw new Error(`SSE ${url} closed after ${frames.length}/${count} frames`);
}

function parseFrame(raw: string): SseFrame {
  const frame: SseFrame = { data: '' };
  for (const line of raw.split('\n')) {
    const sep = line.indexOf(':');
    if (sep <= 0) continue; // blank or comment line
    const field = line.slice(0, sep);
    const value = line.slice(sep + 1).replace(/^ /, '');
    if (field === 'data') frame.data += frame.data ? `\n${value}` : value;
    else if (field === 'id') frame.id = value;
    else if (field === 'event') frame.event = value;
  }
  return frame;
}

/**
 * Wrap `data` in Nest's SSE shape `{ type, id, data, retry }`, typed as the
 * DOM `MessageEvent` (which has no `id`).
 */
export function toMessageEvent<DataType>(
  n: number,
  data: DataType,
): MessageEvent<DataType> {
  return {
    type: 'message',
    id: n,
    data,
    retry: 0,
  } as unknown as MessageEvent<DataType>;
}

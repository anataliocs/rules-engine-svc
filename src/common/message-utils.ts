/**
 * Build SSE Response `MessageEvent` object setting `data` to the return value
 * of the `sdkFunction` wrapper around an SDK function.
 * `DataType` generic indicates the DTO type to be returned.
 *
 * @returns  `Promise<MessageEvent<DataType>>`
 */
export async function buildMessageEvent<DataType>(
  n: number,
  sdkFunction: () => Promise<DataType>,
): Promise<MessageEvent<DataType>> {
  return toMessageEvent(n, await sdkFunction());
}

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

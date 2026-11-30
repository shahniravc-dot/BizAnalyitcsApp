export interface WarehouseConfig {
  CLICKHOUSE_URL: string;
  CLICKHOUSE_USER: string;
  CLICKHOUSE_PASSWORD: string;
  CLICKHOUSE_DATABASE: string;
}
export async function warehouseQuery(
  config: WarehouseConfig,
  sql: string,
  options: { maxBytes?: number } = {},
): Promise<string> {
  const url = new URL(config.CLICKHOUSE_URL);
  url.searchParams.set('database', config.CLICKHOUSE_DATABASE);
  const response = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': 'text/plain',
      'X-ClickHouse-User': config.CLICKHOUSE_USER,
      'X-ClickHouse-Key': config.CLICKHOUSE_PASSWORD,
    },
    body: sql,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('Warehouse request failed (' + response.status + ')');
  if (!options.maxBytes || !response.body) return response.text();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > options.maxBytes) throw new Error('Warehouse response limit exceeded');
      chunks.push(result.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

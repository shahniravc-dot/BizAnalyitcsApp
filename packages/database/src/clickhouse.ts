export interface WarehouseConfig {
  CLICKHOUSE_URL: string;
  CLICKHOUSE_USER: string;
  CLICKHOUSE_PASSWORD: string;
  CLICKHOUSE_DATABASE: string;
}
export async function warehouseQuery(config: WarehouseConfig, sql: string): Promise<string> {
  const url = new URL(config.CLICKHOUSE_URL);
  url.searchParams.set('database', config.CLICKHOUSE_DATABASE);
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      'X-ClickHouse-User': config.CLICKHOUSE_USER,
      'X-ClickHouse-Key': config.CLICKHOUSE_PASSWORD,
    },
    body: sql,
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Warehouse request failed (${response.status})`);
  return response.text();
}

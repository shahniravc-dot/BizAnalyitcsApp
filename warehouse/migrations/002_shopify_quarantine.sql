CREATE TABLE IF NOT EXISTS shopify_quarantine (
  tenant_id UUID, store_id UUID, source_id UUID, event_id String, entity_type LowCardinality(String),
  external_id String, reason String, payload String, received_at DateTime64(3,'UTC') DEFAULT now64(3)
) ENGINE=ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(received_at) ORDER BY (tenant_id,store_id,source_id,event_id)
TTL toDateTime(received_at)+INTERVAL 30 DAY DELETE;

ALTER TABLE raw_events ADD COLUMN IF NOT EXISTS source_api_version LowCardinality(String) DEFAULT '';

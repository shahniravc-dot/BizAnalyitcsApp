import { shopifyApiVersion } from './client.js';
import { warehouseQuery } from '../../../database/src/clickhouse.js';
import type { WarehouseConfig } from '../../../database/src/clickhouse.js';
import type { ShopifyLease } from '../../../database/src/shopify-worker.js';
import {
  coreTables,
  verticalTables,
  dateTime,
  digest,
  mapRoot,
  object,
  text,
  timestamp,
  version,
} from './mapping.js';
import type { DataRow, SourceContext } from './mapping.js';

export interface RedactionPlan {
  customer: string | null;
  orders: string[];
  refunds: string[];
  fulfillments: string[];
  discounts: string[];
}
const tables = new Set([
  'raw_events',
  'staging_entities',
  'shopify_quarantine',
  ...Object.values(coreTables),
  ...Object.values(verticalTables),
]);
export function sqlString(value: string): string {
  return (
    "'" +
    value
      .replaceAll('\\', '\\\\')
      .replaceAll("'", "\\'")
      .replaceAll('\n', '\\n')
      .replaceAll('\r', '\\r')
      .replaceAll('\0', '') +
    "'"
  );
}
export function sourceWhere(context: SourceContext) {
  return (
    'tenant_id=' +
    sqlString(context.tenant) +
    ' AND store_id=' +
    sqlString(context.store) +
    ' AND source_id=' +
    sqlString(context.connection)
  );
}
export class ShopifyWarehouse {
  constructor(private readonly config: WarehouseConfig) {}
  async insert(table: string, rows: DataRow[]) {
    if (!tables.has(table)) throw new Error('Unknown warehouse table');
    if (!rows.length) return;
    await warehouseQuery(
      this.config,
      'INSERT INTO ' +
        table +
        ' FORMAT JSONEachRow\n' +
        rows.map((row) => JSON.stringify(row)).join('\n'),
    );
  }
  async ingest(input: unknown, context: SourceContext, lease: ShopifyLease, invalid?: string) {
    const payload = JSON.stringify(input);
    const row = input && typeof input === 'object' && !Array.isArray(input) ? object(input) : {};
    const id = typeof row.id === 'string' ? row.id : digest(payload);
    const customer =
      row.customer && typeof row.customer === 'object' ? object(row.customer).id : null;
    const subjects = [id, customer]
      .filter((value): value is string => typeof value === 'string')
      .map(digest);
    if ((await lease.privacy('suppressed', subjects)) === true) return true;
    const rootType = typeof row.__typename === 'string' ? row.__typename : 'unknown';
    const updated = typeof row.updatedAt === 'string' ? row.updatedAt : context.snapshot;
    const eventId = digest(rootType + ':' + id + ':' + updated + ':' + payload);
    const scope = {
      tenant_id: context.tenant,
      store_id: context.store,
      source_id: context.connection,
    };
    await this.insert('raw_events', [
      {
        ...scope,
        event_id: eventId,
        entity_type: rootType,
        external_id: id,
        source_version: updated,
        source_api_version: shopifyApiVersion,
        payload,
        payload_sha256: digest(payload),
        schema_version: 1,
      },
    ]);
    let mapped;
    try {
      if (invalid) throw new Error(invalid);
      mapped = mapRoot(input, context);
    } catch (error) {
      const reason =
        error instanceof Error && /^[a-z_]+$/.test(error.message)
          ? error.message
          : 'invalid_source_record';
      await this.insert('shopify_quarantine', [
        { ...scope, event_id: eventId, entity_type: rootType, external_id: id, reason, payload },
      ]);
      return false;
    }
    const rootUpdated =
      row.__typename === 'InventoryItem'
        ? context.snapshot
        : typeof row.updatedAt === 'string'
          ? row.updatedAt
          : typeof row.createdAt === 'string'
            ? row.createdAt
            : context.snapshot;
    const rootVersion = version(
      context.mappingChangedAt && Date.parse(context.mappingChangedAt) > Date.parse(rootUpdated)
        ? context.mappingChangedAt
        : rootUpdated,
      input,
    );
    const normalized: DataRow[] = [];
    const prepared: { table: string; record: DataRow }[] = [];
    const rootTypes: Record<string, string> = {
      Product: 'product',
      Customer: 'customer',
      Order: 'order',
      InventoryItem: 'inventory_item',
      Location: 'location',
      Collection: 'collection',
    };
    const rootKind = rootTypes[rootType]!;
    const rootState = await lease.entity(
      rootKind,
      id,
      timestamp(row.createdAt ?? context.snapshot),
      null,
      { rootId: id, seenAt: context.snapshot },
      version(rootUpdated, input),
    );
    if (
      rootState.deletedVersion &&
      BigInt(rootState.deletedVersion) >= BigInt(version(rootUpdated, input))
    )
      return true;
    for (const entity of mapped) {
      const externalId = text(entity.value.external_id);
      const state = await lease.entity(
        entity.type,
        externalId,
        entity.createdAt,
        null,
        {
          parentType: entity.parent?.type,
          parentId: entity.parent?.id,
          rootId: id,
          seenAt: context.snapshot,
        },
        version(entity.updatedAt, entity.value),
      );
      const entityVersion = version(
        context.mappingChangedAt &&
          Date.parse(context.mappingChangedAt) > Date.parse(entity.updatedAt)
          ? context.mappingChangedAt
          : entity.updatedAt,
        entity.value,
      );
      if (
        state.deletedVersion &&
        BigInt(state.deletedVersion) >= BigInt(version(entity.updatedAt, entity.value))
      )
        continue;
      if (
        state.createdAt &&
        new Date(state.createdAt).getTime() !== new Date(entity.createdAt).getTime() &&
        row.createdAt
      ) {
        await this.insert('shopify_quarantine', [
          {
            ...scope,
            event_id: eventId,
            entity_type: entity.type,
            external_id: externalId,
            reason: 'source_creation_date_changed',
            payload,
          },
        ]);
        return false;
      }
      const record = {
        ...scope,
        created_at: dateTime(state.createdAt ?? entity.createdAt),
        source_updated_at: dateTime(entity.updatedAt),
        version: entityVersion,
        is_deleted: 0,
        schema_version: 1,
        ...entity.value,
      };
      prepared.push({ table: entity.table, record });
      normalized.push(record);
    }
    for (const item of prepared) await this.insert(item.table, [item.record]);
    await this.insert('staging_entities', [
      {
        ...scope,
        external_id: id,
        entity_type: rootType,
        created_at: dateTime(typeof row.createdAt === 'string' ? row.createdAt : context.snapshot),
        source_updated_at: dateTime(rootUpdated),
        version: rootVersion,
        is_deleted: 0,
        schema_version: 1,
        mapping_version: 1,
        validated_payload: JSON.stringify(normalized),
        validation_errors: '[]',
      },
    ]);
    const missing = await lease.reconcile(
      id,
      [
        rootKind + ':' + id,
        ...mapped.map((entity) => entity.type + ':' + text(entity.value.external_id)),
      ],
      rootVersion,
    );
    for (const entity of missing)
      await this.tombstone(
        entity.entity_type,
        entity.external_id,
        entity.created_at,
        rootUpdated,
        rootVersion,
        context,
      );
    return true;
  }
  async tombstone(
    type: string,
    id: string,
    createdAt: string | null,
    updatedAt: string,
    sourceVersion: string,
    context: SourceContext,
  ) {
    if (!createdAt || !coreTables[type]) return;
    const value = {
      tenant_id: context.tenant,
      store_id: context.store,
      source_id: context.connection,
      external_id: id,
      created_at: dateTime(createdAt),
      source_updated_at: dateTime(updatedAt),
      version: sourceVersion,
      is_deleted: 1,
      schema_version: 1,
    };
    await this.insert(coreTables[type]!, [value]);
    if (['product', 'variant', 'order', 'customer'].includes(type))
      await this.insert(verticalTables[context.vertical]!, [
        { ...value, entity_type: type, registry_version: 1, mapping_version: 1 },
      ]);
  }
  async remove(
    type: string,
    id: string,
    when: string,
    context: SourceContext,
    lease: ShopifyLease,
  ) {
    const cutoff = (BigInt(new Date(when).getTime()) * 1000000n + 999999n).toString();
    const state = await lease.entity(type, id, null, cutoff);
    await this.tombstone(type, id, state.createdAt, when, cutoff, context);
    const missing = await lease.reconcile(id, [], cutoff, true);
    for (const child of missing)
      await this.tombstone(
        child.entity_type,
        child.external_id,
        child.created_at,
        when,
        cutoff,
        context,
      );
  }
  async exportCustomer(context: SourceContext, customer: string, orderIds: string[]) {
    const predicate = sourceWhere(context);
    const values = orderIds.map(sqlString).join(',') || "''";
    const orders =
      'SELECT external_id FROM core_orders FINAL WHERE ' +
      predicate +
      ' AND (customer_id=' +
      sqlString(customer) +
      ' OR external_id IN (' +
      values +
      '))';
    const refunds =
      'SELECT external_id FROM core_refunds FINAL WHERE ' +
      predicate +
      ' AND order_id IN (' +
      orders +
      ')';
    const fulfillments =
      'SELECT external_id FROM core_fulfillments FINAL WHERE ' +
      predicate +
      ' AND order_id IN (' +
      orders +
      ')';
    const discounts =
      'SELECT discount_id FROM core_discount_allocations FINAL WHERE ' +
      predicate +
      ' AND order_id IN (' +
      orders +
      ')';
    const filters: Record<string, string> = {
      customer: 'external_id=' + sqlString(customer),
      order: 'external_id IN (' + orders + ')',
      order_line_item: 'order_id IN (' + orders + ')',
      payment: 'order_id IN (' + orders + ')',
      refund: 'order_id IN (' + orders + ')',
      fulfillment: 'order_id IN (' + orders + ')',
      discount_allocation: 'order_id IN (' + orders + ')',
      refund_line_item: 'refund_id IN (' + refunds + ')',
      fulfillment_line_item: 'fulfillment_id IN (' + fulfillments + ')',
      discount: 'external_id IN (' + discounts + ')',
    };
    for (const table of Object.values(verticalTables))
      filters[table] =
        "(entity_type='customer' AND external_id=" +
        sqlString(customer) +
        ") OR (entity_type='order' AND external_id IN (" +
        orders +
        '))';
    const result: Record<string, unknown[]> = {};
    let bytes = 0;
    for (const [type, filter] of Object.entries(filters)) {
      const rows = await warehouseQuery(
        this.config,
        'SELECT * FROM ' +
          (coreTables[type] ?? type) +
          ' FINAL WHERE ' +
          predicate +
          ' AND (' +
          filter +
          ') FORMAT JSONEachRow',
        { maxBytes: 16 * 1024 * 1024 },
      );
      bytes += Buffer.byteLength(rows);
      if (bytes > 16 * 1024 * 1024) throw new Error('privacy_export_limit');
      result[type] = rows
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    }
    return result;
  }
  async planRedaction(
    context: SourceContext,
    customer: string | null,
    orderIds: string[],
  ): Promise<RedactionPlan> {
    const predicate = sourceWhere(context);
    const ids = async (sql: string) => {
      const rows = await warehouseQuery(this.config, sql + ' FORMAT JSONEachRow', {
        maxBytes: 16 * 1024 * 1024,
      });
      return rows
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => text(object(JSON.parse(line)).external_id));
    };
    const orders = [...orderIds];
    if (customer)
      orders.push(
        ...(await ids(
          'SELECT external_id FROM core_orders FINAL WHERE ' +
            predicate +
            ' AND customer_id=' +
            sqlString(customer),
        )),
      );
    const unique = [...new Set(orders)];
    const values = unique.map(sqlString).join(',') || "''";
    return {
      customer,
      orders: unique,
      refunds: customer
        ? await ids(
            'SELECT external_id FROM core_refunds FINAL WHERE ' +
              predicate +
              ' AND order_id IN (' +
              values +
              ')',
          )
        : [],
      fulfillments: customer
        ? await ids(
            'SELECT external_id FROM core_fulfillments FINAL WHERE ' +
              predicate +
              ' AND order_id IN (' +
              values +
              ')',
          )
        : [],
      discounts: customer
        ? await ids(
            'SELECT discount_id AS external_id FROM core_discount_allocations FINAL WHERE ' +
              predicate +
              ' AND order_id IN (' +
              values +
              ')',
          )
        : [],
    };
  }
  async redact(context: SourceContext, plan: RedactionPlan) {
    const predicate = sourceWhere(context);
    const list = (items: string[]) => items.map(sqlString).join(',') || "''";
    const values = list(plan.orders);
    if (plan.customer) {
      const filters: Record<string, string> = {
        customer: 'external_id=' + sqlString(plan.customer),
        order: 'external_id IN (' + values + ')',
        order_line_item: 'order_id IN (' + values + ')',
        payment: 'order_id IN (' + values + ')',
        refund: 'order_id IN (' + values + ')',
        fulfillment: 'order_id IN (' + values + ')',
        discount_allocation: 'order_id IN (' + values + ')',
        refund_line_item: 'refund_id IN (' + list(plan.refunds) + ')',
        fulfillment_line_item: 'fulfillment_id IN (' + list(plan.fulfillments) + ')',
        discount: 'external_id IN (' + list(plan.discounts) + ')',
      };
      for (const [type, filter] of Object.entries(filters))
        await warehouseQuery(
          this.config,
          'ALTER TABLE ' +
            coreTables[type] +
            ' DELETE WHERE ' +
            predicate +
            ' AND ' +
            filter +
            ' SETTINGS mutations_sync=2',
        );
      const verticalFilter =
        "(entity_type='customer' AND external_id=" +
        sqlString(plan.customer) +
        ") OR (entity_type='order' AND external_id IN (" +
        values +
        '))';
      for (const table of Object.values(verticalTables))
        await warehouseQuery(
          this.config,
          'ALTER TABLE ' +
            table +
            ' DELETE WHERE ' +
            predicate +
            ' AND (' +
            verticalFilter +
            ') SETTINGS mutations_sync=2',
        );
    } else {
      for (const table of [...Object.values(coreTables), ...Object.values(verticalTables)])
        await warehouseQuery(
          this.config,
          'ALTER TABLE ' + table + ' DELETE WHERE ' + predicate + ' SETTINGS mutations_sync=2',
        );
    }
    for (const table of ['raw_events', 'staging_entities', 'shopify_quarantine'])
      await warehouseQuery(
        this.config,
        'ALTER TABLE ' + table + ' DELETE WHERE ' + predicate + ' SETTINGS mutations_sync=2',
      );
  }
}

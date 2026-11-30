import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { ValidateFunction } from 'ajv';
import { z } from 'zod';

export type DataRow = Record<string, unknown>;
export interface SourceContext {
  tenant: string;
  connection: string;
  store: string;
  vertical: string;
  currency: string;
  timezone: string;
  snapshot: string;
  mappings: Record<string, AttributeMapping>;
  mappingChangedAt?: string;
  mappingVersion?: number;
}
export interface MappedEntity {
  table: string;
  type: string;
  value: DataRow;
  createdAt: string;
  updatedAt: string;
  parent?: { type: string; id: string };
}
export const coreTables: Record<string, string> = {
  fulfillment: 'core_fulfillments',
  fulfillment_line_item: 'core_fulfillment_line_items',
  discount: 'core_discounts',
  discount_allocation: 'core_discount_allocations',
  product_collection: 'core_product_collections',
  product: 'core_products',
  variant: 'core_variants',
  customer: 'core_customers',
  order: 'core_orders',
  order_line_item: 'core_order_line_items',
  payment: 'core_payments',
  refund: 'core_refunds',
  refund_line_item: 'core_refund_line_items',
  inventory: 'core_inventory_snapshots',
  location: 'core_locations',
  collection: 'core_collections',
};
export const verticalTables: Record<string, string> = {
  'home-art': 'vertical_home_art',
  fashion: 'vertical_fashion',
  beauty: 'vertical_beauty',
  food: 'vertical_food',
  jewelry: 'vertical_jewelry',
};
export function object(value: unknown): DataRow {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('object_required');
  return value as DataRow;
}
export function nodes(value: unknown): DataRow[] {
  if (value == null) return [];
  if (Array.isArray(value)) return value.map(object);
  const connection = object(value);
  if (Array.isArray(connection.nodes)) return connection.nodes.map(object);
  if (Array.isArray(connection.edges))
    return connection.edges.map((edge) => object(object(edge).node));
  throw new Error('connection_shape');
}
function requiredNodes(value: unknown): DataRow[] {
  if (value == null) throw new Error('required_connection_missing');
  return nodes(value);
}
export function text(value: unknown): string {
  return z.string().parse(value);
}
export function timestamp(value: unknown): string {
  return z.iso.datetime({ offset: true }).parse(value);
}
export function dateTime(value: string): string {
  return new Date(timestamp(value)).toISOString().replace('T', ' ').replace('Z', '');
}
export function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
export function version(updatedAt: string, payload: unknown): string {
  const milliseconds = BigInt(Date.parse(timestamp(updatedAt)));
  return (
    milliseconds * 1000000n +
    (BigInt('0x' + digest(JSON.stringify(payload)).slice(0, 5)) % 1000000n)
  ).toString();
}
function money(value: unknown): string {
  const set = object(value);
  const amount = set.shopMoney ? object(set.shopMoney).amount : set.amount;
  return z
    .string()
    .regex(/^-?\d{1,16}(?:\.\d{1,4})?$/)
    .parse(amount);
}
function sumAmounts(values: string[]): string {
  const total = values.reduce((sum, value) => {
    const [whole, fraction = ''] = value.split('.');
    const negative = value.startsWith('-');
    const scaled =
      (negative ? -1n : 1n) *
      (BigInt(whole!.replace('-', '')) * 10000n + BigInt(fraction.padEnd(4, '0')));
    return sum + scaled;
  }, 0n);
  return z
    .string()
    .regex(/^\d{1,16}\.\d{4}$/)
    .parse((total / 10000n).toString() + '.' + (total % 10000n).toString().padStart(4, '0'));
}
function optionalId(value: unknown): string | null {
  return value ? text(object(value).id) : null;
}
function nullableText(value: unknown): string | null {
  return value == null ? null : text(value);
}
const require = createRequire(import.meta.url);
const Ajv = require('ajv/dist/2020').default;
const ajv = new Ajv({ strict: true, allErrors: true });
require('ajv-formats')(ajv);
ajv.addKeyword('x-pii');
const registry = JSON.parse(readFileSync('packages/verticals/registry.json', 'utf8')) as {
  id: string;
  version: number;
  schema: { properties: Record<string, { type: string; 'x-pii'?: boolean }> };
}[];
const validators = new Map<string, ValidateFunction>(
  registry.map((entry) => [entry.id, ajv.compile(entry.schema)]),
);
export type AttributeEntity = 'product' | 'variant' | 'order' | 'customer';
export interface AttributeMapping {
  namespace: string;
  key: string;
  entity?: AttributeEntity;
}
export function attributeSelections(
  context: SourceContext,
  entity: AttributeEntity,
): [string, AttributeMapping][] {
  const fields = registry.find((entry) => entry.id === context.vertical)?.schema.properties;
  if (!fields) throw new Error('unknown_vertical');
  return Object.entries(context.mappings).filter(([field, mapping]) => {
    const property = fields[field];
    if (!property) throw new Error('unknown_vertical_attribute');
    const target = mapping.entity ?? 'product';
    if (target !== entity) return false;
    if (property['x-pii'] && !['order', 'customer'].includes(target))
      throw new Error('personal_attribute_requires_subject');
    return true;
  });
}
export function metafieldAlias(field: string) {
  return 'commerce_meta_' + field;
}
function attributes(row: DataRow, context: SourceContext, entity: AttributeEntity): DataRow {
  const result: DataRow = {};
  const fields = registry.find((entry) => entry.id === context.vertical)!.schema.properties;
  for (const [field] of attributeSelections(context, entity)) {
    const raw = row[metafieldAlias(field)];
    if (raw === undefined) throw new Error('required_metafield_missing');
    if (raw === null) continue;
    const value = text(object(raw).value);
    result[field] = fields[field]!.type === 'string' ? value : JSON.parse(value);
    if (
      typeof result[field] === 'number' &&
      !Number.isSafeInteger(result[field]) &&
      !value.includes('.')
    )
      throw new Error('invalid_vertical_number');
  }
  const validate = validators.get(context.vertical)!;
  if (!validate(result)) throw new Error('invalid_vertical_attributes');
  return result;
}

export function mapRoot(input: unknown, context: SourceContext): MappedEntity[] {
  const row = object(input);
  const id = z
    .string()
    .regex(/^gid:\/\/shopify\/[A-Za-z]+\/\d+(?:\?.*)?$/)
    .parse(row.id);
  const dated = ['Product', 'Customer', 'Order', 'InventoryItem'].includes(String(row.__typename));
  const createdAt = timestamp(dated ? row.createdAt : context.snapshot);
  const updatedAt = timestamp(row.__typename === 'Location' ? context.snapshot : row.updatedAt);
  const output: MappedEntity[] = [];
  function add(
    type: string,
    entity: DataRow,
    fields: DataRow,
    parent?: { type: string; id: string },
  ) {
    output.push({
      table: coreTables[type]!,
      type,
      value: { external_id: text(entity.id), ...fields },
      createdAt: timestamp(entity.createdAt ?? createdAt),
      updatedAt: timestamp(entity.updatedAt ?? updatedAt),
      parent,
    });
  }
  function addVertical(
    type: AttributeEntity,
    entity: DataRow,
    parent?: { type: string; id: string },
    values = attributes(entity, context, type),
  ) {
    const columns = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        key,
        Array.isArray(value) ? JSON.stringify(value) : value,
      ]),
    );
    output.push({
      table: verticalTables[context.vertical]!,
      type,
      parent,
      createdAt: timestamp(entity.createdAt ?? createdAt),
      updatedAt: timestamp(entity.updatedAt ?? updatedAt),
      value: {
        external_id: text(entity.id),
        entity_type: type,
        registry_version: 1,
        mapping_version: context.mappingVersion ?? 1,
        ...columns,
      },
    });
  }

  switch (row.__typename) {
    case 'Product': {
      const values = attributes(row, context, 'product');
      add('product', row, {
        title: text(row.title),
        status: text(row.status),
        vendor: nullableText(row.vendor),
        source_attributes: JSON.stringify(values),
      });
      addVertical('product', row, undefined, values);
      for (const collection of requiredNodes(row.collections))
        add(
          'product_collection',
          { id: id + '/collection/' + text(collection.id) },
          { product_id: id, collection_id: text(collection.id) },
          { type: 'product', id },
        );
      for (const variant of requiredNodes(row.variants)) {
        addVertical('variant', variant, { type: 'product', id });
        add(
          'variant',
          variant,
          {
            product_id: id,
            sku: nullableText(variant.sku),
            title: text(variant.title),
            price: z
              .string()
              .regex(/^-?\d{1,16}(?:\.\d{1,4})?$/)
              .parse(variant.price),
            currency: context.currency,
            unit_cost:
              variant.inventoryItem && object(variant.inventoryItem).unitCost
                ? money(object(variant.inventoryItem).unitCost)
                : null,
          },
          { type: 'product', id },
        );
      }
      break;
    }
    case 'Customer':
      addVertical('customer', row);
      add('customer', row, {
        email: nullableText(row.email),
        display_name: nullableText(row.displayName),
        is_anonymous: false,
      });
      break;
    case 'Order': {
      addVertical('order', row);
      const currency = z
        .string()
        .regex(/^[A-Z]{3}$/)
        .parse(row.currencyCode);
      add('order', row, {
        customer_id: optionalId(row.customer),
        status: text(row.displayFinancialStatus),
        currency,
        gross_amount: sumAmounts(
          requiredNodes(row.lineItems).map((line) => money(line.originalTotalSet)),
        ),
        discount_amount: money(row.totalDiscountsSet),
        tax_amount: money(row.totalTaxSet),
        shipping_amount: money(row.totalShippingPriceSet),
        reporting_currency: null,
        reporting_gross: null,
        fx_rate: null,
        is_test: z.boolean().parse(row.test),
      });
      for (const line of requiredNodes(row.lineItems))
        add(
          'order_line_item',
          line,
          {
            order_id: id,
            variant_id: optionalId(line.variant),
            product_id: optionalId(line.product),
            title: text(line.title),
            quantity: z.number().int().nonnegative().parse(line.quantity).toString(),
            gross_amount: money(line.originalTotalSet),
            discount_amount: money(line.totalDiscountSet),
            currency,
            unit_cost: null,
          },
          { type: 'order', id },
        );
      for (const line of requiredNodes(row.lineItems)) {
        for (const [index, allocation] of requiredNodes(line.discountAllocations).entries()) {
          const application = object(allocation.discountApplication);
          const discountId = id + '/discount/' + String(application.index);
          add(
            'discount',
            { id: discountId },
            {
              title: text(application.code ?? application.title ?? application.__typename),
              discount_type: text(application.__typename),
            },
            { type: 'order', id },
          );
          add(
            'discount_allocation',
            { id: text(line.id) + '/allocation/' + index },
            {
              order_id: id,
              order_line_item_id: text(line.id),
              discount_id: discountId,
              amount: money(allocation.allocatedAmountSet),
              currency,
            },
            { type: 'order', id },
          );
        }
      }
      for (const fulfillment of requiredNodes(row.fulfillments)) {
        add(
          'fulfillment',
          fulfillment,
          {
            order_id: id,
            status: text(fulfillment.status),
            shipped_at: fulfillment.inTransitAt
              ? dateTime(timestamp(fulfillment.inTransitAt))
              : null,
            delivered_at: fulfillment.deliveredAt
              ? dateTime(timestamp(fulfillment.deliveredAt))
              : null,
          },
          { type: 'order', id },
        );
        for (const line of requiredNodes(fulfillment.fulfillmentLineItems))
          add(
            'fulfillment_line_item',
            { ...line, createdAt: fulfillment.createdAt },
            {
              fulfillment_id: text(fulfillment.id),
              order_line_item_id: text(object(line.lineItem).id),
              quantity: z.number().int().nonnegative().parse(line.quantity).toString(),
            },
            { type: 'order', id },
          );
      }
      for (const payment of requiredNodes(row.transactions))
        add(
          'payment',
          payment,
          {
            order_id: id,
            kind: text(payment.kind),
            status: text(payment.status),
            amount: money(payment.amountSet),
            currency,
            processed_at: dateTime(timestamp(payment.processedAt ?? payment.createdAt)),
          },
          { type: 'order', id },
        );
      for (const refund of requiredNodes(row.refunds)) {
        add(
          'refund',
          refund,
          {
            order_id: id,
            amount: money(refund.totalRefundedSet),
            currency,
            processed_at: dateTime(timestamp(refund.createdAt)),
          },
          { type: 'order', id },
        );
        for (const line of requiredNodes(refund.refundLineItems))
          add(
            'refund_line_item',
            { ...line, createdAt: refund.createdAt },
            {
              refund_id: text(refund.id),
              order_line_item_id: optionalId(line.lineItem),
              quantity: z.number().int().nonnegative().parse(line.quantity).toString(),
              amount: money(line.subtotalSet),
              currency,
            },
            { type: 'order', id },
          );
      }
      break;
    }
    case 'InventoryItem': {
      const quantities = requiredNodes(row.inventoryLevels);
      const variants = requiredNodes(row.variants);
      for (const level of quantities) {
        const values = requiredNodes(level.quantities);
        const available = values.find((quantity) => quantity.name === 'available');
        const committed = values.find((quantity) => quantity.name === 'committed');
        for (const variant of variants)
          add(
            'inventory',
            { ...level, id: text(level.id) + '&variant=' + encodeURIComponent(text(variant.id)) },
            {
              variant_id: text(variant.id),
              location_id: text(object(level.location).id),
              observed_at: dateTime(timestamp(level.updatedAt)),
              available: z.number().int().parse(available?.quantity),
              committed: committed ? z.number().int().parse(committed.quantity) : null,
              unit_cost: row.unitCost ? money(row.unitCost) : null,
              currency: context.currency,
            },
            { type: 'variant', id: text(variant.id) },
          );
      }
      break;
    }
    case 'Location':
      add('location', row, { name: text(row.name), timezone: context.timezone });
      break;
    case 'Collection':
      add('collection', row, { title: text(row.title) });
      break;
    default:
      throw new Error('unsupported_shopify_entity');
  }
  return output;
}

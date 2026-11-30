import { attributeSelections, metafieldAlias } from './mapping.js';
import type { AttributeEntity, SourceContext } from './mapping.js';

export const syncEntities = [
  'products',
  'customers',
  'orders',
  'inventory',
  'locations',
  'collections',
] as const;
export type SyncEntity = (typeof syncEntities)[number];
export function bulkQuery(
  entity: SyncEntity,
  since: string,
  until: string,
  marker: string,
  full: boolean,
  context: SourceContext,
): string {
  const metadata = (kind: AttributeEntity) =>
    attributeSelections(context, kind)
      .map(
        ([field, mapping]) =>
          metafieldAlias(field) +
          ':metafield(namespace:' +
          JSON.stringify(mapping.namespace) +
          ',key:' +
          JSON.stringify(mapping.key) +
          '){value}',
      )
      .join(' ');
  const filter = JSON.stringify('updated_at:>=' + since + ' updated_at:<=' + until);
  const fields: Record<SyncEntity, string> = {
    products:
      'products' +
      (full ? '' : '(query:' + filter + ')') +
      '{edges{node{__typename id createdAt updatedAt title status vendor collections{edges{node{id}}} @PRODUCT_META@ variants{edges{node{id createdAt updatedAt title sku price inventoryItem{id unitCost{amount currencyCode}} @VARIANT_META@}}}}}}',
    customers:
      'customers' +
      (full ? '' : '(query:' + filter + ')') +
      '{edges{node{__typename id createdAt updatedAt email displayName @CUSTOMER_META@}}}',
    orders:
      'orders(query:' +
      filter +
      '){edges{node{__typename id createdAt updatedAt currencyCode displayFinancialStatus test customer{id} @ORDER_META@ totalPriceSet{shopMoney{amount}} totalDiscountsSet{shopMoney{amount}} totalTaxSet{shopMoney{amount}} totalShippingPriceSet{shopMoney{amount}} lineItems{edges{node{id title quantity originalTotalSet{shopMoney{amount}} totalDiscountSet{shopMoney{amount}} variant{id} product{id} discountAllocations{allocatedAmountSet{shopMoney{amount}} discountApplication{__typename index ... on DiscountCodeApplication{code} ... on AutomaticDiscountApplication{title} ... on ManualDiscountApplication{title} ... on ScriptDiscountApplication{title}}}}}} fulfillments{id createdAt updatedAt status inTransitAt deliveredAt fulfillmentLineItems{edges{node{id quantity lineItem{id}}}}} transactions{id kind status createdAt processedAt amountSet{shopMoney{amount currencyCode}}} refunds{id createdAt totalRefundedSet{shopMoney{amount currencyCode}} refundLineItems{edges{node{id quantity lineItem{id} subtotalSet{shopMoney{amount currencyCode}}}}}}}}}',
    inventory:
      'inventoryItems{edges{node{__typename id createdAt updatedAt unitCost{amount currencyCode} variants{edges{node{id}}} inventoryLevels{edges{node{id createdAt updatedAt location{id} quantities(names:["available","committed"]){name quantity}}}}}}}',
    locations: 'locations{edges{node{__typename id name isActive}}}',
    collections: 'collections{edges{node{__typename id title updatedAt}}}',
  };
  const selected = fields[entity]
    .replaceAll('@PRODUCT_META@', metadata('product'))
    .replaceAll('@VARIANT_META@', metadata('variant'))
    .replaceAll('@CUSTOMER_META@', metadata('customer'))
    .replaceAll('@ORDER_META@', metadata('order'));
  return 'query CommerceHub_' + marker.replaceAll('-', '') + '_' + entity + '{' + selected + '}';
}
export const subscriptionTopics = [
  'ORDERS_CREATE',
  'ORDERS_UPDATED',
  'ORDERS_CANCELLED',
  'ORDERS_DELETE',
  'PRODUCTS_CREATE',
  'PRODUCTS_UPDATE',
  'PRODUCTS_DELETE',
  'CUSTOMERS_CREATE',
  'CUSTOMERS_UPDATE',
  'CUSTOMERS_DELETE',
  'REFUNDS_CREATE',
  'INVENTORY_LEVELS_UPDATE',
  'INVENTORY_LEVELS_CONNECT',
  'INVENTORY_LEVELS_DISCONNECT',
  'INVENTORY_ITEMS_UPDATE',
  'INVENTORY_ITEMS_DELETE',
  'COLLECTIONS_CREATE',
  'COLLECTIONS_UPDATE',
  'COLLECTIONS_DELETE',
  'APP_UNINSTALLED',
];

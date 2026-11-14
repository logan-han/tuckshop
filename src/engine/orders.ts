import type {
  HistoryOrder,
  Menu,
  MenuItem,
  PlaceOrderError,
  PlaceOrderOption,
  PlaceOrderRequest,
  PlaceOrdersBody,
  PlaceOrdersResponse,
  PlacedOrderResponse,
  Student,
  StudentService,
} from '../api/types';
import { findOption, itemTitle, orderAmount, round2, type Selection } from './pricing';
import { dateOf } from './schedule';

/** Error codes the portal's placeOrder module maps (its own enum, copied verbatim). */
export const ORDER_ERRORS: Record<number, string> = {
  100: 'That date cannot be ordered for.',
  101: 'The canteen does not serve this school on that date.',
  102: 'This service is not available on that date.',
  103: 'This student is not linked to that service.',
  104: 'An item is sold out or no longer on the menu for that date.',
  105: 'Not enough money in the wallet for these orders.',
  106: 'Prices changed since the menu was loaded. Check the menu again.',
  107: 'This order goes over the daily spending limit.',
  108: 'Flexischools could not place this order.',
  109: 'The cut-off time for that date has passed.',
  110: 'The student is not assigned to a class yet.',
  111: 'The student’s class is no longer valid.',
  114: 'Not enough money in the wallet for this student’s order.',
  115: 'The order total is negative.',
  116: 'There is already an identical order in this batch.',
  119: 'This batch was already submitted.',
};

export function describeOrderError(error: PlaceOrderError | null | undefined): string {
  if (!error) return 'Flexischools could not place this order.';
  return error.errorMessage || ORDER_ERRORS[error.errorCode] || `Error ${error.errorCode}.`;
}

export function findMenuItem(menu: Menu, itemKey: string): MenuItem | undefined {
  for (const category of menu.itemCategories) {
    const item = category.items.find((i) => i.itemKey === itemKey);
    if (item) return item;
  }
  return undefined;
}

export interface AvailabilityCheck {
  ok: boolean;
  problems: string[];
  /** Selections re-pointed at the item definitions from this date's menu, so prices are current. */
  selections: Selection[];
}

/** Whether every chosen item can be ordered from this date's menu, quantities included. */
export function checkAvailability(menu: Menu, selections: Selection[]): AvailabilityCheck {
  const problems: string[] = [];
  const refreshed: Selection[] = [];
  for (const selection of selections) {
    const item = findMenuItem(menu, selection.item.itemKey);
    if (!item) {
      problems.push(`${selection.item.name} is not on the menu`);
      continue;
    }
    if (!item.inStock) {
      problems.push(item.unavailabilityMessage?.trim() || `${item.name} is sold out`);
      continue;
    }
    if (
      item.hasQuantitySellLimit &&
      item.quantityLeft !== null &&
      item.quantityLeft < selection.quantity
    ) {
      problems.push(`Only ${item.quantityLeft} of ${item.name} left`);
      continue;
    }
    const outOfStockOption = selection.options
      .map((choice) => findOption(item, choice.optionKey))
      .find((option) => option && !option.inStock);
    if (outOfStockOption) {
      problems.push(`${outOfStockOption.name} is sold out for ${item.name}`);
      continue;
    }
    if (item.itemPrice !== selection.item.itemPrice) {
      problems.push(`${item.name} is now $${item.itemPrice.toFixed(2)}`);
    }
    refreshed.push({ ...selection, item });
  }
  return { ok: problems.length === 0, problems, selections: refreshed };
}

export interface PlannedOrder {
  /** YYYY-MM-DD */
  date: string;
  /** Local date-time from the fulfilment dates call, e.g. 2026-09-10T12:40:00 */
  dueDate: string;
  selections: Selection[];
}

/** Chosen options, then every default the parent unticked flagged isExcluded, as the portal sends them. */
function orderOptions(selection: Selection): PlaceOrderOption[] {
  const chosen = selection.options.map((choice) => ({
    optionKey: choice.optionKey,
    quantity: choice.quantity,
    isExcluded: false,
    isDefault: findOption(selection.item, choice.optionKey)?.isDefault ?? false,
  }));
  const unticked = selection.item.optionSets
    .flatMap((set) => set.options)
    .filter((o) => o.isDefault && !selection.options.some((c) => c.optionKey === o.optionKey))
    .map((o) => ({ optionKey: o.optionKey, quantity: 1, isExcluded: true, isDefault: true }));
  return [...chosen, ...unticked];
}

export function toPlaceOrderRequest(
  student: Student,
  service: StudentService,
  order: PlannedOrder,
  orderRequestId: string,
): PlaceOrderRequest {
  return {
    orderRequestId,
    studentKey: student.studentKey,
    supplierServiceKey: service.supplierServiceKey,
    supplierKey: service.supplierKey,
    dueDate: order.dueDate,
    orderAmount: orderAmount(order.selections),
    items: order.selections.map((selection) => ({
      itemKey: selection.item.itemKey,
      quantity: selection.quantity,
      options: orderOptions(selection),
      questions: selection.questions.map((q) => ({ questionKey: q.questionKey, answer: q.answer })),
    })),
    orderOrigin: 'Normal',
  };
}

export function buildPlaceOrdersBody(params: {
  student: Student;
  service: StudentService;
  orders: PlannedOrder[];
  feePerOrder: number;
  cartKey: string;
  requestIds: string[];
}): PlaceOrdersBody {
  const placeOrderRequests = params.orders.map((order, index) =>
    toPlaceOrderRequest(params.student, params.service, order, params.requestIds[index]),
  );
  const totalCartAmount = round2(
    placeOrderRequests.reduce((sum, request) => sum + request.orderAmount + params.feePerOrder, 0),
  );
  return { cartKey: params.cartKey, totalCartAmount, placeOrderRequests };
}

export interface OrderOutcome {
  date: string;
  placed: boolean;
  message: string;
  orderKey?: string;
}

/** Pairs each planned order with what Flexischools said about it. */
export function summariseOutcomes(
  orders: PlannedOrder[],
  requestIds: string[],
  response: PlaceOrdersResponse,
): OrderOutcome[] {
  const byRequestId = new Map<string, PlacedOrderResponse>();
  for (const result of response.ordersResponse ?? []) {
    if (result.orderRequestId) byRequestId.set(result.orderRequestId, result);
  }
  return orders.map((order, index) => {
    const result = byRequestId.get(requestIds[index]) ?? response.ordersResponse?.[index];
    if (!result) {
      return {
        date: order.date,
        placed: false,
        message: describeOrderError(response.cartError),
      };
    }
    const orderKey =
      typeof result.orderKey === 'string' ? result.orderKey : (result.orderKey?.value ?? undefined);
    return {
      date: order.date,
      placed: result.orderPlaced,
      message: result.orderPlaced
        ? 'Placed'
        : describeOrderError(result.error ?? response.cartError),
      orderKey: result.orderPlaced ? orderKey : undefined,
    };
  });
}

/** "Chicken Tenders, Hot Dog": what the orders already placed for a date contain. */
export function describeOrders(orders: HistoryOrder[]): string {
  return orders.flatMap((o) => o.orderItems.map((i) => itemTitle(i.itemDisplayName))).join(', ');
}

/** Live orders already placed, by date. */
export type ExistingOrders = ReadonlyMap<string, HistoryOrder[]>;

/** Cancelled by the parent or by the canteen: CancelledByUser, CancelledBySupplier. */
export function isCancelled(order: HistoryOrder): boolean {
  return order.orderState.startsWith('Cancelled');
}

/** Live (not cancelled) orders per date for this student and service. */
export function existingOrdersByDate(
  history: { presentOrders: Array<{ orders: HistoryOrder[] }> },
  studentKey: string,
  supplierServiceKey: string,
): Map<string, HistoryOrder[]> {
  const map = new Map<string, HistoryOrder[]>();
  for (const group of history.presentOrders) {
    for (const order of group.orders) {
      if (order.studentKey.value !== studentKey) continue;
      if (order.supplierServiceKey !== supplierServiceKey) continue;
      if (isCancelled(order)) continue;
      const date = dateOf(order.dueDate);
      map.set(date, [...(map.get(date) ?? []), order]);
    }
  }
  return map;
}

/**
 * Dates sent in a cart that got no answer, so they may or may not have been placed. Sending one
 * again reuses its keys, so if the first try did go through Flexischools sees a repeat (error 119,
 * "already submitted") rather than a second cart to charge for.
 */
export interface PendingBatch {
  /** Whose dates these are: studentKey|supplierServiceKey. */
  owner: string;
  /** Per date: the cart and request id it went out with, and the orders the date had then. */
  dates: Record<string, { cartKey: string; requestId: string; had: string[] }>;
}

/** Whose pending dates a cart's are: one child's orders from one service. */
export function batchOwner(student: Student, service: StudentService): string {
  return `${student.studentKey}|${service.supplierServiceKey}`;
}

/** The unanswered cart, when it is this owner's; another child's or service's is never reused. */
export function pendingFor(pending: PendingBatch | null, owner: string): PendingBatch | null {
  return pending?.owner === owner ? pending : null;
}

/** The child and service a batchOwner key names, while both are still on the account. */
export function findOwner(
  students: Student[],
  owner: string,
): { student: Student; service: StudentService } | undefined {
  for (const student of students) {
    const service = student.services.find((svc) => batchOwner(student, svc) === owner);
    if (service) return { student, service };
  }
  return undefined;
}

/** Keys for a cart: an unanswered cart's for any of its dates, fresh ones otherwise. */
export function batchKeys(
  orders: PlannedOrder[],
  pending: PendingBatch | null,
  owner: string,
  mint: () => string,
): { cartKey: string; requestIds: string[] } {
  const held = pendingFor(pending, owner)?.dates ?? {};
  const earlier = orders.map((order) => held[order.date]).find(Boolean);
  return {
    cartKey: earlier?.cartKey ?? mint(),
    requestIds: orders.map((order) => held[order.date]?.requestId ?? mint()),
  };
}

/** Records a cart that got no answer, noting the orders each of its dates already had. */
export function holdBatch(
  pending: PendingBatch | null,
  owner: string,
  sent: { cartKey: string; requestIds: string[]; orders: PlannedOrder[] },
  had: (date: string) => HistoryOrder[],
): PendingBatch {
  const dates = { ...(pendingFor(pending, owner)?.dates ?? {}) };
  sent.orders.forEach((order, index) => {
    dates[order.date] ??= {
      cartKey: sent.cartKey,
      requestId: sent.requestIds[index],
      had: had(order.date).map((o) => o.orderKey.value),
    };
  });
  return { owner, dates };
}

/** Pending dates, less those `gone` says are settled; null once none are left. */
function keepDates(
  pending: PendingBatch | null,
  gone: (date: string, entry: PendingBatch['dates'][string]) => boolean,
): PendingBatch | null {
  if (!pending) return null;
  const left = Object.entries(pending.dates).filter(([date, entry]) => !gone(date, entry));
  if (left.length === Object.keys(pending.dates).length) return pending;
  return left.length ? { ...pending, dates: Object.fromEntries(left) } : null;
}

/** Drops the pending dates that order history now shows a new order for: those went through. */
export function settleBatch(
  pending: PendingBatch | null,
  existing: ExistingOrders,
): PendingBatch | null {
  return keepDates(pending, (date, { had }) =>
    (existing.get(date) ?? []).some((o) => !had.includes(o.orderKey.value)),
  );
}

/**
 * Flexischools answered a cart it had not seen, so its earlier unanswered try never arrived and
 * none of that cart's dates were placed by it.
 */
export function releaseCart(pending: PendingBatch | null, cartKey: string): PendingBatch | null {
  return keepDates(pending, (_, entry) => entry.cartKey === cartKey);
}

/** Flexischools turned the cart away as one it has had before (error 119). */
export function alreadySubmitted(response: PlaceOrdersResponse): boolean {
  return (
    response.cartError?.errorCode === 119 ||
    (response.ordersResponse ?? []).some((result) => result.error?.errorCode === 119)
  );
}

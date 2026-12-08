import { and, eq, inArray, sql } from "drizzle-orm";
import { orderItemOptions, orderItems, orders, tableSessions } from "../db/schema.ts";
import type { TableSession } from "../db/schema.ts";
import type { DbTransaction } from "../db/index.ts";
import type { PricedLine } from "./orderPricing.ts";
import { allocateOrderNumber, ORDER_COUNT_STATUSES } from "./orders.ts";

export type PlacementError = {
  kind: "error";
  status: number;
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

const countSessionOrders = async (tx: DbTransaction, sessionId: string) => {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(orders)
    .where(and(eq(orders.tableSessionId, sessionId), inArray(orders.status, ORDER_COUNT_STATUSES)));
  return row?.count ?? 0;
};

// Checkout holds the current session row lock before checking these
// rules. The pending order and remaining slots belong to the entire visit.
export async function checkPlacementLimit(
  tx: DbTransaction,
  sessionId: string,
  orderLimit: number,
): Promise<PlacementError | { kind: "ok"; ordersUsed: number }> {
  const [pending] = await tx
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.tableSessionId, sessionId), eq(orders.status, "pending_confirmation")))
    .limit(1);
  if (pending)
    return {
      kind: "error",
      status: 409,
      code: "ORDER_AWAITING_CONFIRMATION",
      message: "Your first order is waiting for staff confirmation. Please wait before placing another order.",
    };

  const ordersUsed = await countSessionOrders(tx, sessionId);
  if (ordersUsed >= orderLimit)
    return {
      kind: "error",
      status: 409,
      code: "ORDER_LIMIT_REACHED",
      message: "This table has reached its order limit. Please contact staff to place another order.",
      details: { orderLimit, ordersUsed, ordersRemaining: 0 },
    };
  return { kind: "ok", ordersUsed };
}

type OrderLine = Pick<PricedLine, "menuItem" | "quantity" | "note" | "options" | "lineTotal">;

export async function insertOrder(
  tx: DbTransaction,
  input: {
    id: string;
    session: TableSession;
    now: Date;
    shopTimezone: string;
    customerName: string;
    total: string;
    lines: OrderLine[];
  },
) {
  const { id, session, now, shopTimezone, customerName, total, lines } = input;
  const orderNumber = await allocateOrderNumber(tx, now, shopTimezone);
  const [created] = await tx
    .insert(orders)
    .values({
      id,
      orderNumber,
      customerName,
      tableSessionId: session.id,
      tableId: session.tableId,
      status: session.status === "pending" ? "pending_confirmation" : "received",
      subtotal: total,
      total,
    })
    .returning({ id: orders.id });
  if (!created) throw new Error("order insert returned no row");

  for (const line of lines) {
    const [orderItem] = await tx
      .insert(orderItems)
      .values({
        orderId: created.id,
        menuItemId: line.menuItem.id,
        nameSnapshot: line.menuItem.name,
        unitPriceSnapshot: line.menuItem.price,
        quantity: line.quantity,
        note: line.note,
        lineTotal: line.lineTotal,
      })
      .returning({ id: orderItems.id });
    if (!orderItem) throw new Error("order item insert returned no row");

    if (line.options.length > 0)
      await tx.insert(orderItemOptions).values(line.options.map((option) => ({
        orderItemId: orderItem.id,
        optionId: option.id,
        nameSnapshot: option.name,
        groupNameSnapshot: option.groupName,
        priceDeltaSnapshot: option.priceDelta,
      })));
  }
  return created.id;
}

export const refreshOrderVisit = (tx: DbTransaction, sessionId: string, now: Date) =>
  tx.update(tableSessions).set({ lastActivityAt: now }).where(eq(tableSessions.id, sessionId));

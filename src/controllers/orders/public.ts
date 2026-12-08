import { and, eq } from "drizzle-orm";
import type { Request, Response } from "express";
import { db } from "../../db/index.ts";
import { orders, tableSessions } from "../../db/schema.ts";
import { CURRENCY } from "../../configs/currency.ts";
import { parseUuid } from "../../lib/helpers.ts";
import {
  customerOrderView,
  CUSTOMER_CANCELLABLE_STATUSES,
  loadOrderView,
  loadSessionOrders,
  summarizeOrders,
} from "../../lib/orders.ts";
import type { PlacementError } from "../../lib/orderPlacement.ts";
import { readShopSettings } from "../../lib/settings.ts";
import { idleCutoff } from "../../lib/tableSessions.ts";
import { getTableSessionContext } from "../../middlewares/tableSession.ts";

const sessionRequired = (res: Response) =>
  res.status(409).json({
    success: false,
    code: "TABLE_SESSION_REQUIRED",
    message: "Scan the table QR code again to start or join this table.",
  });

const orderNotFound = (res: Response) =>
  res.status(404).json({
    success: false,
    code: "ORDER_NOT_FOUND",
    message: "Order not found.",
  });

export const listCustomerOrders = async (req: Request, res: Response) => {
  const context = getTableSessionContext(res);
  if (req.query.sessionId !== context.session.id)
    return sessionRequired(res);
  const settings = await readShopSettings();
  const result = await db.transaction(
    async (tx) => {
      const [session] = await tx
        .select()
        .from(tableSessions)
        .where(eq(tableSessions.id, context.session.id))
        .limit(1);
      if (
        !session ||
        session.status === "closed" ||
        session.lastActivityAt < idleCutoff(settings, new Date())
      )
        return null;
      return { session, views: await loadSessionOrders(session.id, tx) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  if (!result) return sessionRequired(res);
  const { session, views } = result;
  const summary = summarizeOrders(views);

  return res.json({
    success: true,
    currency: CURRENCY,
    data: {
      session: {
        id: session.id,
        status: session.status,
        createdAt: session.createdAt.toISOString(),
        startedAt: session.startedAt?.toISOString() ?? null,
        lastActivityAt: session.lastActivityAt.toISOString(),
      },
      orders: views.map(customerOrderView),
      summary: {
        orderLimit: context.table.orderLimit,
        orderCount: views.length,
        ordersUsed: summary.ordersUsed,
        ordersRemaining: Math.max(
          0,
          context.table.orderLimit - summary.ordersUsed,
        ),
        total: summary.total,
        awaitingConfirmation: views.some(
          (view) => view.status === "pending_confirmation",
        ),
      },
    },
  });
};

export const cancelCustomerOrder = async (req: Request, res: Response) => {
  const id = parseUuid(req.params.id);
  if (!id) return orderNotFound(res);

  const context = getTableSessionContext(res);
  if (req.query.sessionId !== context.session.id)
    return sessionRequired(res);
  const settings = await readShopSettings();

  const result = await db.transaction(
    async (
      tx,
    ): Promise<
      | PlacementError
      | { kind: "session" }
      | { kind: "not-found" }
      | { kind: "ok"; id: string }
    > => {
      const [order] = await tx
        .select({ id: orders.id, status: orders.status })
        .from(orders)
        .where(
          and(eq(orders.id, id), eq(orders.tableSessionId, context.session.id)),
        )
        .limit(1)
        .for("update");
      if (!order) return { kind: "not-found" };

      // Order lifecycle mutations consistently lock the order before the
      // session, avoiding lock inversion with staff confirm/status actions.
      const [session] = await tx
        .select()
        .from(tableSessions)
        .where(eq(tableSessions.id, context.session.id))
        .limit(1)
        .for("update");
      const now = new Date();
      if (
        !session ||
        session.status === "closed" ||
        session.lastActivityAt < idleCutoff(settings, now)
      )
        return { kind: "session" };

      if (!CUSTOMER_CANCELLABLE_STATUSES.includes(order.status)) {
        const code =
          order.status === "cancelled"
            ? "ORDER_ALREADY_CANCELLED"
            : order.status === "rejected"
              ? "ORDER_REJECTED"
              : "ORDER_NOT_CANCELLABLE";
        const message =
          order.status === "cancelled"
            ? "This order was already cancelled."
            : order.status === "rejected"
              ? "This order was rejected."
              : "Staff have started preparing this order. Please ask staff if you need to cancel it.";
        return { kind: "error", status: 409, code, message };
      }

      await tx
        .update(orders)
        .set({
          status: "cancelled",
          cancelledAt: now,
          cancelledBy: "customer",
          cancelledByUserId: null,
          cancellationReason: null,
          updatedAt: now,
        })
        .where(eq(orders.id, order.id));
      await tx
        .update(tableSessions)
        .set({ lastActivityAt: now })
        .where(eq(tableSessions.id, session.id));

      return { kind: "ok", id: order.id };
    },
  );

  if (result.kind === "session") return sessionRequired(res);
  if (result.kind === "not-found") return orderNotFound(res);
  if (result.kind === "error")
    return res.status(result.status).json({
      success: false,
      code: result.code,
      message: result.message,
      ...(result.details ? { details: result.details } : {}),
    });

  const order = await loadOrderView(result.id);
  if (!order) throw new Error("cancelled order could not be reloaded");
  return res.json({
    success: true,
    currency: CURRENCY,
    data: customerOrderView(order),
  });
};

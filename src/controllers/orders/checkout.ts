import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Request, Response } from "express";
import { CURRENCY } from "../../configs/currency.ts";
import { db } from "../../db/index.ts";
import { checkoutAttempts, shopTables, tableSessions } from "../../db/schema.ts";
import type { TableSession } from "../../db/schema.ts";
import type { DbTransaction } from "../../db/index.ts";
import { matchesReview, quoteDraft, submissionHash } from "../../lib/checkout.ts";
import { pgCode } from "../../lib/helpers.ts";
import { orderingNetworkFailure, readOrderingNetwork, requestOrderingAddress } from "../../lib/orderingNetwork.ts";
import { checkPlacementLimit, insertOrder, refreshOrderVisit } from "../../lib/orderPlacement.ts";
import type { PlacementError } from "../../lib/orderPlacement.ts";
import { customerOrderView, loadOrderView } from "../../lib/orders.ts";
import { readShopSettings } from "../../lib/settings.ts";
import type { ShopSettings } from "../../lib/settings.ts";
import { getStoreStatus } from "../../lib/storeHours.ts";
import { idleCutoff } from "../../lib/tableSessions.ts";
import { isWellFormedToken } from "../../lib/tokens.ts";
import type { CheckoutPlacementInput, CheckoutResolutionInput, CheckoutReviewInput } from "../../validators/checkout.ts";

type CheckoutResult = PlacementError | { kind: "ok"; data: unknown; status?: number };
type LockedVisit = { session: TableSession; orderLimit: number; settings: ShopSettings; now: Date };

const invalidQR: PlacementError = {
  kind: "error", status: 404, code: "INVALID_TABLE_QR",
  message: "This table QR code is invalid or no longer active. Please ask staff for help.",
};
const visitEnded: PlacementError = {
  kind: "error", status: 409, code: "TABLE_SESSION_REQUIRED",
  message: "Scan the table QR code again to start or join this table.",
};
const attemptClosed: PlacementError = {
  kind: "error", status: 409, code: "ORDER_ATTEMPT_CLOSED",
  message: "This request did not place an order and cannot be submitted again. Use a new request ID.",
};

async function atCheckoutVisit(
  req: Request,
  sessionId: string,
  run: (tx: DbTransaction, visit: LockedVisit) => Promise<CheckoutResult>,
): Promise<CheckoutResult> {
  const token = req.get("x-table-token");
  if (!isWellFormedToken(token)) return invalidQR;
  const address = requestOrderingAddress(req);

  // Repeatable read gives menu, options and hours a coherent snapshot; retry when a
  // concurrent placement or resolution wins the race to change that snapshot.
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const [table] = await tx.select({
          id: shopTables.id, active: shopTables.active, orderLimit: shopTables.orderLimit,
        }).from(shopTables).where(eq(shopTables.qrToken, token)).limit(1).for("no key update");
        if (!table?.active) return invalidQR;
        const [session] = await tx.select().from(tableSessions)
          .where(and(eq(tableSessions.id, sessionId), eq(tableSessions.tableId, table.id)))
          .limit(1).for("update");
        if (!session || session.status === "closed") return visitEnded;

        const now = new Date();
        const settings = await readShopSettings(tx);
        if (session.lastActivityAt < idleCutoff(settings, now)) return visitEnded;
        const network = await orderingNetworkFailure(address, () => readOrderingNetwork(tx));
        if (network) return { kind: "error", ...network };
        return run(tx, { session, orderLimit: table.orderLimit, settings, now });
      }, { isolationLevel: "repeatable read" });
    } catch (error) {
      if (pgCode(error) !== "40001") throw error;
      if (attempt === 4)
        return {
          kind: "error", status: 503, code: "CHECKOUT_BUSY",
          message: "Checkout is busy. Retry using the same request ID.",
        };
    }
  }
}

const respond = (res: Response, result: CheckoutResult) => {
  if (result.kind === "ok")
    return res.status(result.status ?? 200).json({ success: true, currency: CURRENCY, data: result.data });
  const { kind: _kind, status, ...error } = result;
  return res.status(status).json({ success: false, ...error });
};

async function findAttempt(tx: DbTransaction, input: CheckoutResolutionInput) {
  const [existing] = await tx.select().from(checkoutAttempts)
    .where(and(
      eq(checkoutAttempts.tableSessionId, input.sessionId),
      eq(checkoutAttempts.requestId, input.requestId),
    )).limit(1);
  return existing;
}

export const reviewCheckout = async (req: Request, res: Response) => {
  const input = req.body as CheckoutReviewInput;
  return respond(res, await atCheckoutVisit(req, input.sessionId, (tx) => quoteDraft(tx, input)));
};

export const placeCheckout = async (req: Request, res: Response) => {
  const input = req.body as CheckoutPlacementInput;
  const hash = submissionHash(input);
  return respond(res, await atCheckoutVisit(req, input.sessionId, async (tx, visit) => {
    const existing = await findAttempt(tx, input);
    if (existing) {
      if (!existing.receipt) return attemptClosed;
      if (existing.submissionHash !== hash)
        return {
          kind: "error", status: 409, code: "CHECKOUT_REQUEST_CONFLICT",
          message: "This request ID has already been used for a different submission.",
        };
      return { kind: "ok", data: existing.receipt };
    }

    const { session, orderLimit, settings, now } = visit;
    const store = await getStoreStatus(now, settings, tx);
    if (!store.isOpen)
      return {
        kind: "error", status: 409, code: "STORE_CLOSED",
        message: "The store is closed right now. Ordering opens again during store hours.",
        details: { nextOpen: store.nextOpen },
      };
    const limit = await checkPlacementLimit(tx, session.id, orderLimit);
    if (limit.kind === "error") return limit;
    const quote = await quoteDraft(tx, input);
    if (quote.kind === "error") return quote;
    if (!matchesReview(quote.data.reviewToken, input.reviewToken))
      return {
        kind: "error", status: 409, code: "CHECKOUT_REVIEW_REQUIRED",
        message: "The draft or menu changed. Review the latest prices before placing the order.",
      };

    const orderId = await insertOrder(tx, {
      id: randomUUID(), session, shopTimezone: settings.shopTimezone, now,
      customerName: input.customerName, total: quote.data.totals.total, lines: quote.data.items,
    });
    const order = await loadOrderView(orderId, tx);
    if (!order) throw new Error("placed order could not be reloaded");
    const ordersUsed = limit.ordersUsed + 1;
    const receipt = {
      order: customerOrderView(order),
      summary: { orderLimit, ordersUsed, ordersRemaining: orderLimit - ordersUsed },
    };
    // A concurrent seal may already exist in a later snapshot. PostgreSQL
    // raises 40001 here under repeatable read, rolling back all order writes.
    const [attempt] = await tx.insert(checkoutAttempts).values({
      tableSessionId: session.id, requestId: input.requestId, submissionHash: hash, receipt,
    }).onConflictDoNothing().returning({ requestId: checkoutAttempts.requestId });
    if (!attempt) throw new Error("checkout receipt could not be recorded");
    await refreshOrderVisit(tx, session.id, now);
    return { kind: "ok", status: 201, data: receipt };
  }));
};

export const resolveCheckout = async (req: Request, res: Response) => {
  const input = req.body as CheckoutResolutionInput;
  return respond(res, await atCheckoutVisit(req, input.sessionId, async (tx) => {
    const existing = await findAttempt(tx, input);
    if (existing?.receipt) return { kind: "ok", data: existing.receipt };
    if (!existing) {
      const [sealed] = await tx.insert(checkoutAttempts).values({
        tableSessionId: input.sessionId, requestId: input.requestId,
      }).onConflictDoNothing().returning({ requestId: checkoutAttempts.requestId });
      if (!sealed) throw new Error("checkout request could not be sealed");
    }
    return attemptClosed;
  }));
};

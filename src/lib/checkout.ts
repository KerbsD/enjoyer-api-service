import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { inArray } from "drizzle-orm";
import { env } from "../configs/env.ts";
import type { DbTransaction } from "../db/index.ts";
import { menuItems } from "../db/schema.ts";
import type { CheckoutPlacementInput, CheckoutReviewInput } from "../validators/checkout.ts";
import {
  loadItemOptionGroups,
  priceDraftLine,
  summarizeDraft,
  validateOptionSelection,
} from "./orderPricing.ts";
import type { PricedLine, OptionGroupForValidation } from "./orderPricing.ts";
import type { PlacementError } from "./orderPlacement.ts";

export async function quoteDraft(tx: DbTransaction, input: CheckoutReviewInput) {
  const rows = await tx.select({
    id: menuItems.id,
    name: menuItems.name,
    price: menuItems.price,
    isAvailable: menuItems.isAvailable,
    isHidden: menuItems.isHidden,
  }).from(menuItems).where(inArray(menuItems.id, input.items.map((item) => item.menuItemId)));
  const menu = new Map(rows.map((row) => [row.id, row]));
  const groups = new Map<number, OptionGroupForValidation[]>();
  const items: PricedLine[] = [];

  for (const [line, draft] of input.items.entries()) {
    const menuItem = menu.get(draft.menuItemId);
    if (!menuItem || menuItem.isHidden || !menuItem.isAvailable)
      return {
        kind: "error", status: 409, code: "MENU_ITEM_UNAVAILABLE",
        message: "An item is no longer available. Update your draft and review it again.",
        details: { line, menuItemId: draft.menuItemId },
      } satisfies PlacementError;
    let itemGroups = groups.get(menuItem.id);
    if (!itemGroups) {
      itemGroups = await loadItemOptionGroups(tx, menuItem.id);
      groups.set(menuItem.id, itemGroups);
    }
    const selection = validateOptionSelection(itemGroups, draft.optionIds);
    if (!selection.ok) {
      const { ok: _ok, code, message, ...details } = selection;
      return {
        kind: "error", status: code === "OPTION_UNAVAILABLE" ? 409 : 400,
        code, message, details: { ...details, line, menuItemId: menuItem.id },
      } satisfies PlacementError;
    }
    items.push(priceDraftLine({ menuItem, quantity: draft.quantity, note: draft.note, options: selection.options }));
  }

  const totals = summarizeDraft(items);
  if (BigInt(totals.total.replace(".", "")) > 9_999_999_999n)
    return {
      kind: "error", status: 400, code: "ORDER_TOTAL_TOO_LARGE",
      message: "The order exceeds the maximum total. Reduce the quantities and review it again.",
    } satisfies PlacementError;

  // Bind the visit, sequence of selections, notes, prices and the exact labels
  // that will be snapshotted. Unselected catalog changes do not invalidate it.
  const reviewToken = createHmac("sha256", env.ACCESS_TOKEN_SECRET)
    .update(JSON.stringify(["checkout-review-v1", input.sessionId, items.map((line) => [
      line.menuItem.id, line.menuItem.name, line.menuItem.price, line.quantity, line.note,
      line.options.map((option) => [option.id, option.name, option.groupId, option.groupName, option.priceDelta]),
    ])]))
    .digest("hex");
  return { kind: "ok" as const, data: { sessionId: input.sessionId, items, totals, reviewToken } };
}

export const matchesReview = (expected: string, submitted: string) =>
  timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(submitted, "hex"));

// Hash a canonical request rather than raw JSON (property order and option
// ordering are not part of submission identity).
export const submissionHash = (input: CheckoutPlacementInput) =>
  createHash("sha256").update(JSON.stringify([
    input.customerName, input.reviewToken, input.items.map((line) => [
      line.menuItemId, line.quantity, line.optionIds, line.note,
    ]),
  ])).digest("hex");

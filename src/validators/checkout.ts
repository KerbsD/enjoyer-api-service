import { z } from "zod";
import { validateBody } from "../lib/validate.ts";

const id = z.number().int().min(1).max(2_147_483_647);
const sessionId = z.uuid().transform((value) => value.toLowerCase());
const requestId = z.uuidv4().transform((value) => value.toLowerCase());
const draftLine = z.strictObject({
  menuItemId: id,
  quantity: z.number().int().min(1).max(99),
  optionIds: z.array(id).max(50)
    .refine((ids) => new Set(ids).size === ids.length, "Option IDs must be unique.")
    .default([])
    .transform((ids) => ids.toSorted((a, b) => a - b)),
  note: z.string().trim().max(500).default("")
    .refine((value) => !value.includes("\0"), "Notes cannot contain a NUL character."),
});
const review = z.strictObject({ sessionId, items: z.array(draftLine).min(1).max(50) });
const placement = review.extend({
  requestId,
  customerName: z.string().trim().min(1).max(48)
    .refine((name) => !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(name), "Enter a single-line name."),
  reviewToken: z.string().regex(/^[0-9a-f]{64}$/),
});
const resolution = z.strictObject({ sessionId, requestId });

export type CheckoutReviewInput = z.infer<typeof review>;
export type CheckoutPlacementInput = z.infer<typeof placement>;
export type CheckoutResolutionInput = z.infer<typeof resolution>;
export const validateCheckoutReview = validateBody(review);
export const validateCheckoutPlacement = validateBody(placement);
export const validateCheckoutResolution = validateBody(resolution);

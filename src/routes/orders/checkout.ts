import express from "express";
import { placeCheckout, resolveCheckout, reviewCheckout } from "../../controllers/orders/checkout.ts";
import { validateCheckoutPlacement, validateCheckoutResolution, validateCheckoutReview } from "../../validators/checkout.ts";

const router = express.Router();
// Fifty lines can each carry 500 characters (up to six bytes per escaped
// UTF-16 code unit) and up to 50 option IDs, plus placement metadata.
const draftBody = express.json({ limit: "192kb" });
router.post("/review", draftBody, validateCheckoutReview, reviewCheckout);
router.post("/resolve", express.json({ limit: "10kb" }), validateCheckoutResolution, resolveCheckout);
router.post("/", draftBody, validateCheckoutPlacement, placeCheckout);
export default router;

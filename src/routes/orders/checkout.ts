import express from "express";
import { placeCheckout, resolveCheckout, reviewCheckout } from "../../controllers/orders/checkout.ts";
import { validateCheckoutPlacement, validateCheckoutResolution, validateCheckoutReview } from "../../validators/checkout.ts";

const router = express.Router();
router.post("/review", validateCheckoutReview, reviewCheckout);
router.post("/resolve", validateCheckoutResolution, resolveCheckout);
router.post("/", validateCheckoutPlacement, placeCheckout);
export default router;

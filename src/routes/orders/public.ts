import express from "express";
import {
  cancelCustomerOrder,
  listCustomerOrders,
} from "../../controllers/orders/public.ts";
import { requireOrderingNetwork } from "../../middlewares/requireOrderingNetwork.ts";
import { requireTableSession } from "../../middlewares/tableSession.ts";

const router = express.Router();
router.get("/", requireOrderingNetwork, requireTableSession, listCustomerOrders);
router.post("/:id/cancel", requireOrderingNetwork, requireTableSession, cancelCustomerOrder);

export default router;

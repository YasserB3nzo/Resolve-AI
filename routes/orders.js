"use strict";

const { Router } = require("express");
const ordersController = require("../controllers/orders");

function ordersRouter(model) {
  const router = Router();
  const orders = ordersController(model);
  router.get("/", orders.list);
  router.post("/", orders.create);
  router.delete("/:orderId", orders.deleteUnconfirmed);
  router.post("/:orderId/call", orders.updateCall);
  return router;
}

module.exports = ordersRouter;

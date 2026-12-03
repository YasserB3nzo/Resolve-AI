"use strict";

const path = require("node:path");
const express = require("express");
const { MongoClient } = require("mongodb");
const createOrderModel = require("./models/order");
const orderSession = require("./middleware/order-session");
const ordersRouter = require("./routes/orders");
const attachVoiceGateway = require("./AI pipeline/voice-gateway");

async function start() {
  const app = express();
  const mongo = new MongoClient(process.env.MONGODB_URI || "mongodb://127.0.0.1:27017", {
    serverSelectionTimeoutMS: 5000,
  });
  const db = mongo.db(process.env.MONGODB_DB || "resolve_ai");
  const orders = await createOrderModel(db);

  app.disable("x-powered-by");
  app.enable("case sensitive routing");
  app.enable("strict routing");
  app.get(["/", "/index.html", "/historique.html"], orderSession, (req, res) => {
    const file = req.path === "/historique.html" ? "historique.html" : "index.html";
    res.sendFile(path.join(__dirname, file));
  });
  app.use("/assets", express.static(path.join(__dirname, "assets")));
  app.get(["/catalogue.js", "/storefront.js", "/storefront.css", "/historique.js", "/call-audio.js", "/ringtone.js", "/microphone-worklet.js"], (req, res) => {
    res.sendFile(path.join(__dirname, req.path.slice(1)));
  });
  app.use("/api/orders", orderSession, express.json({ limit: "12kb" }), ordersRouter(orders));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === "entity.parse.failed" || error.type === "entity.too.large") {
      return res.status(error.status).json({ message: "Le format ou la taille de la demande est invalide." });
    }
    console.error(error);
    res.status(503).json({ message: "Le service de commandes est indisponible. Réessayez dans un instant." });
  });

  const host = process.env.HOST || "127.0.0.1";
  const port = Number(process.env.PORT || 3000);
  const httpServer = app.listen(port, host, () => console.log(`Resolve est disponible sur http://${host}:${port}`));
  attachVoiceGateway(httpServer, orders);
}

start().catch((error) => {
  console.error("Impossible de démarrer Resolve.", error.message);
  process.exit(1);
});

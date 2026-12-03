"use strict";

const { createHash } = require("node:crypto");
const products = require("../catalogue");
const productsById = new Map(products.map((product) => [product.id, product]));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function readText(value, maxLength) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text && text.length <= maxLength ? text : null;
}

function ordersController(model) {
  return {
    async list(req, res) {
      res.json({ orders: await model.list(req.orderOwnerKey) });
    },

    async deleteUnconfirmed(req, res) {
      const result = await model.deleteUnconfirmed(req.orderOwnerKey, req.params.orderId);
      if (result === "protected") return res.status(409).json({ message: "Seules les commandes non confirmées peuvent être supprimées." });
      if (result === "missing") return res.status(404).json({ message: "Commande introuvable." });
      return res.status(204).end();
    },

    async create(req, res) {
      const { requestId, items: requestedItems } = req.body ?? {};
      const name = readText(req.body?.name, 100);
      const address = readText(req.body?.address, 300);
      const phone = readText(req.body?.phone, 40);

      if (!name || !address) {
        return res.status(400).json({ message: "Saisissez votre nom et votre adresse de livraison." });
      }
      if (!phone || !/^\+?[\d ().-]+$/.test(phone) || !/^\d{8,15}$/.test(phone.replace(/\D/g, ""))) {
        return res.status(400).json({ message: "Saisissez un numéro de téléphone valide." });
      }
      if (typeof requestId !== "string" || !uuid.test(requestId)) {
        return res.status(400).json({ message: "Référence de demande invalide." });
      }
      if (!Array.isArray(requestedItems) || !requestedItems.length || requestedItems.length > products.length) {
        return res.status(400).json({ message: "Ajoutez au moins un article à votre panier." });
      }

      const quantities = new Map();
      for (const item of requestedItems) {
        const { productId, quantity } = item ?? {};
        if (!productsById.has(productId) || quantities.has(productId) ||
          !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
          return res.status(400).json({ message: "Un article ou une quantité est invalide." });
        }
        quantities.set(productId, quantity);
      }

      const items = products.filter(({ id }) => quantities.has(id)).map((product) => ({
        productId: product.id,
        name: product.name,
        quantity: quantities.get(product.id),
        unitPriceCentimes: product.centimes,
      }));
      const totalCentimes = items.reduce((sum, item) => sum + item.unitPriceCentimes * item.quantity, 0);
      const requestHash = createHash("sha256").update(JSON.stringify([
        name, address, phone, items.map(({ productId, quantity }) => [productId, quantity]),
      ])).digest("hex");
      const result = await model.create(req.orderOwnerKey, requestId, requestHash, {
        name, address, phone, items, totalCentimes,
      });
      if (result.conflict) return res.status(409).json({ message: "Cette demande a déjà été utilisée." });
      return res.status(result.created ? 201 : 200).json({ order: result.order, call: result.call });
    },

    async updateCall(req, res) {
      const result = await model.updateCall(req.orderOwnerKey, req.params.orderId, req.body?.action);
      if (result.error === "invalid") return res.status(400).json({ message: "Action d’appel invalide." });
      if (result.error === "missing") return res.status(404).json({ message: "Appel introuvable." });
      if (result.error === "conflict") return res.status(409).json({ message: "L’appel n’est plus disponible pour cette action." });
      return res.json({ call: result.call });
    },
  };
}

module.exports = ordersController;

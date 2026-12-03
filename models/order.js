"use strict";

const { incomingCall, updateCall } = require("../AI pipeline/call-lifecycle");

function publicOrder({ orderId, name, address, phone, items, totalCentimes, status, createdAt }) {
  return { orderId, name, address, phone, items, totalCentimes, status, createdAt };
}

async function createOrderModel(db) {
  const orders = db.collection("orders");
  const counters = db.collection("counters");

  await Promise.all([
    orders.createIndex({ orderId: 1 }, { unique: true }),
    orders.createIndex({ ownerKey: 1, requestId: 1 }, { unique: true }),
    orders.createIndex({ ownerKey: 1, createdAt: -1, _id: -1 }),
    counters.updateOne({ _id: "orders" }, { $setOnInsert: { sequence: 1000 } }, { upsert: true }),
  ]);

  return {
    activeCallOrder(ownerKey, orderId) {
      return orders.findOne({ ownerKey, orderId, "call.status": "active" }, {
        projection: { _id: 0, orderId: 1, name: 1, items: 1, status: 1, "call.direction": 1 },
      });
    },

    async confirmActiveOrder(ownerKey, orderId) {
      const result = await orders.updateOne(
        { ownerKey, orderId, status: "pending", "call.status": "active" },
        { $set: { status: "confirmed", confirmedAt: new Date() } },
      );
      return result.modifiedCount === 1;
    },

    updateCall(ownerKey, orderId, action) {
      return updateCall(orders, ownerKey, orderId, action);
    },

    async list(ownerKey) {
      const results = await orders.find({ ownerKey }).sort({ createdAt: -1, _id: -1 }).toArray();
      return results.map(publicOrder);
    },

    async deleteUnconfirmed(ownerKey, orderId) {
      const key = { ownerKey, orderId };
      const deleted = await orders.deleteOne({ ...key, status: { $in: ["pending", "cancelled", "needs review"] } });
      if (deleted.deletedCount) return "deleted";
      const order = await orders.findOne(key, { projection: { _id: 1 } });
      return order ? "protected" : "missing";
    },

    async create(ownerKey, requestId, requestHash, details) {
      const key = { ownerKey, requestId };

      function existingResult(order) {
        return order.requestHash === requestHash
          ? result(false, order)
          : { conflict: true };
      }

      const existing = await orders.findOne(key);
      if (existing) return existingResult(existing);

      const { sequence } = await counters.findOneAndUpdate(
        { _id: "orders" },
        { $inc: { sequence: 1 } },
        { returnDocument: "after" },
      );

      const createdAt = new Date();
      const order = {
        ...key,
        requestHash,
        orderId: `ORD-${sequence}`,
        ...details,
        currency: "MAD",
        status: "pending",
        deliverySlot: null,
        notes: "",
        createdAt,
        call: incomingCall(createdAt),
      };

      try {
        await orders.insertOne(order);
      } catch (error) {
        if (error.code !== 11000) throw error;
        const concurrentOrder = await orders.findOne(key);
        if (!concurrentOrder) throw error;
        return existingResult(concurrentOrder);
      }

      return result(true, order);
    },
  };
}

function result(created, order) {
  return { created, order: publicOrder(order), call: order.call ? { status: order.call.status, direction: order.call.direction } : null };
}

module.exports = createOrderModel;

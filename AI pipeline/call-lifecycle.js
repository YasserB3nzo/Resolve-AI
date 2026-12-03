"use strict";

const transitions = new Map([
  ["answer", { from: "ringing", to: "active" }],
  ["decline", { from: "ringing", to: "declined" }],
  ["hangup", { from: "active", to: "ended" }],
  // The customer dialling in. Allowed from any state except a call already
  // running, including orders saved before calls existed.
  ["call", { from: { $ne: "active" }, to: "active", direction: "outbound" }],
]);

function incomingCall(createdAt) {
  return { status: "ringing", direction: "inbound", updatedAt: createdAt };
}

async function updateCall(orders, ownerKey, orderId, action) {
  const transition = transitions.get(action);
  if (!transition) return { error: "invalid" };

  const key = { ownerKey, orderId };
  const projection = { _id: 0, call: 1 };
  const changes = { "call.status": transition.to, "call.updatedAt": new Date() };
  if (transition.direction) changes["call.direction"] = transition.direction;

  const updated = await orders.findOneAndUpdate(
    { ...key, "call.status": transition.from },
    { $set: changes },
    { returnDocument: "after", projection },
  );
  if (updated) return { call: callState(updated.call) };

  const order = await orders.findOne(key, { projection });
  if (!order) return { error: "missing" };
  // Dialling in is the one action that does not need an existing call record.
  if (!order.call && action !== "call") return { error: "missing" };
  if (order.call?.status !== transition.to) return { error: "conflict" };
  return { call: callState(order.call) };
}

function callState(call) {
  return { status: call.status, direction: call.direction ?? "inbound" };
}

module.exports = { incomingCall, updateCall };

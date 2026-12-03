"use strict";

const message = document.getElementById("history-message");
const retry = document.getElementById("history-retry");
const shop = document.getElementById("history-shop");
const list = document.getElementById("history-list");
const template = document.getElementById("order-template");
const selectedId = new URLSearchParams(location.search).get("commande");
const decimal = new Intl.NumberFormat("fr-MA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = new Intl.DateTimeFormat("fr-MA", { dateStyle: "long", timeStyle: "short" });
const states = new Map([
  ["pending", "En attente de confirmation"],
  ["confirmed", "Confirmée"],
  ["cancelled", "Annulée"],
  ["needs review", "À vérifier"],
]);
const deletableStates = new Set(["pending", "cancelled", "needs review"]);

function price(centimes) {
  return `${decimal.format(centimes / 100)}\u00a0DH`;
}

async function deleteOrder(orderId, row, button) {
  if (!window.confirm(`Supprimer définitivement la commande ${orderId} ?`)) return;
  button.disabled = true;
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`, {
      method: "DELETE",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 409) {
      await loadOrders();
      message.textContent = "Seules les commandes non confirmées peuvent être supprimées.";
      document.getElementById("history-title").focus();
      return;
    }
    if (!response.ok && response.status !== 404) throw new Error("Suppression indisponible.");
    const adjacent = row.nextElementSibling ?? row.previousElementSibling;
    row.remove();
    message.textContent = response.ok ? `Commande ${orderId} supprimée.` : `La commande ${orderId} n’est plus disponible.`;
    shop.hidden = list.childElementCount > 0;
    (adjacent?.querySelector("h2") ?? shop).focus();
  } catch {
    message.textContent = "Impossible de supprimer la commande. Réessayez.";
    button.disabled = false;
    button.focus();
  }
}

function renderOrder(order) {
  const fragment = template.content.cloneNode(true);
  const row = fragment.querySelector(".history-order");
  row.id = order.orderId;
  row.classList.toggle("history-order-selected", order.orderId === selectedId);
  fragment.querySelector("h2").textContent = order.orderId;
  const time = fragment.querySelector("time");
  time.dateTime = order.createdAt;
  time.textContent = date.format(new Date(order.createdAt));
  fragment.querySelector(".order-status").textContent = states.get(order.status) ?? "Statut indisponible";
  if (deletableStates.has(order.status)) {
    const button = fragment.querySelector(".order-delete");
    button.hidden = false;
    button.setAttribute("aria-label", `Supprimer la commande ${order.orderId}`);
    button.addEventListener("click", () => deleteOrder(order.orderId, row, button));
  }

  for (const field of fragment.querySelectorAll("[data-field]")) {
    field.textContent = order[field.dataset.field];
  }

  const items = fragment.querySelector(".order-items");
  for (const item of order.items) {
    const line = document.createElement("li");
    const name = document.createElement("span");
    const amount = document.createElement("span");
    name.textContent = `${item.quantity} × ${item.name}`;
    amount.textContent = price(item.quantity * item.unitPriceCentimes);
    line.append(name, amount);
    items.append(line);
  }
  fragment.querySelector(".order-total strong").textContent = price(order.totalCentimes);
  return fragment;
}

async function loadOrders() {
  shop.hidden = true;
  retry.hidden = true;
  if (location.protocol === "file:") {
    message.textContent = "Ouvrez la boutique depuis le serveur Resolve pour consulter vos commandes.";
    return;
  }
  message.textContent = "Chargement des commandes…";
  list.setAttribute("aria-busy", "true");
  try {
    const response = await fetch("/api/orders", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Historique indisponible.");
    const { orders } = await response.json();
    list.replaceChildren(...orders.map(renderOrder));
    message.textContent = orders.length ? "" : "Vous n’avez pas encore passé de commande.";
    shop.hidden = orders.length > 0;
    if (selectedId) document.getElementById(selectedId)?.querySelector("h2")?.focus();
  } catch {
    message.textContent = "Impossible de charger vos commandes.";
    retry.hidden = false;
  } finally {
    list.removeAttribute("aria-busy");
  }
}

retry.addEventListener("click", loadOrders);
loadOrders();

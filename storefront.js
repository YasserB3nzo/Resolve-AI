"use strict";

const storageKey = "resolve-demo-cart";
const incomingCallDelayMs = 4000;
const finishedCallDurationMs = 3000;
// How long the customer hears the line ring before the agent picks up.
const dialToneMs = 2600;
const decimal = new Intl.NumberFormat("fr-MA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const byId = (id) => document.getElementById(id);
const price = (centimes) => `${decimal.format(centimes / 100)}\u00a0DH`;
const dialog = byId("cart");
const cartTrigger = byId("cart-trigger");
const cartItems = byId("cart-items");
const checkout = byId("checkout");
const checkoutFields = byId("checkout-fields");
const checkoutFeedback = byId("checkout-feedback");
const submitOrder = byId("submit-order");
const closeCart = dialog.querySelector(".close-cart");
const callIsland = byId("call-island");
const callSignal = callIsland.querySelector(".call-signal");
const callExpand = byId("call-expand");
const callDial = byId("call-dial-button");
const callProcessing = byId("call-processing");
const callContent = byId("call-content");
const callTitle = byId("call-title");
const activeCall = byId("active-call");
const waitingCallOrders = [];
const filters = document.querySelectorAll(".filters button");
const quantities = loadCart();
let sendingOrder = false;
let lastAttempt;
let currentCallOrderId;
let updatingCall = false;
let audioCall;
let finishedCallTimer;
let supportOrderId;
let dialTimer;

function loadCart() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey)) ?? {};
    return new Map(products.flatMap(({ id }) => {
      const count = saved[id];
      return Number.isInteger(count) && count > 0 ? [[id, Math.min(count, 99)]] : [];
    }));
  } catch {
    return new Map();
  }
}

function saveCart() {
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(quantities)));
  } catch {
    // The cart still works in memory if browser storage is unavailable.
  }
}

function renderCatalogue(category) {
  const visible = products.filter((product) => category === "all" || product.category === category);
  byId("product-count").textContent = `${visible.length} article${visible.length === 1 ? "" : "s"}`;
  byId("product-grid").replaceChildren(...visible.map((product) => {
    const fragment = byId("product-template").content.cloneNode(true);
    fragment.querySelector("img").src = product.image;
    fragment.querySelector("h3").textContent = product.name;
    fragment.querySelector(".product-price").textContent = price(product.centimes);
    const button = fragment.querySelector("button");
    button.setAttribute("aria-label", `Ajouter au panier : ${product.name}`);
    button.setAttribute("aria-haspopup", "dialog");
    button.addEventListener("click", () => {
      const added = changeQuantity(product.id, 1);
      openCart();
      if (!added) checkoutFeedback.textContent = "Quantité maximale atteinte.";
    });
    return fragment;
  }));
}

function changeQuantity(id, change) {
  const count = (quantities.get(id) ?? 0) + change;
  if (count > 99) return false;
  if (count <= 0) quantities.delete(id);
  else quantities.set(id, count);
  saveCart();
  renderCart();
  return true;
}

function renderCart() {
  const items = products.filter(({ id }) => quantities.has(id));
  const count = items.reduce((sum, { id }) => sum + quantities.get(id), 0);
  const total = items.reduce((sum, { id, centimes }) => sum + quantities.get(id) * centimes, 0);
  byId("cart-count").textContent = count;
  cartTrigger.setAttribute("aria-label", `Panier, ${count} article${count === 1 ? "" : "s"}`);
  byId("cart-empty").hidden = count > 0;
  checkout.hidden = count === 0;
  byId("cart-total").textContent = price(total);
  cartItems.replaceChildren(...items.map((product, index) => {
    const count = quantities.get(product.id);
    const fragment = byId("cart-item-template").content.cloneNode(true);
    fragment.querySelector("img").src = product.image;
    fragment.querySelector("h3").textContent = product.name;
    fragment.querySelector(".quantity span").textContent = count;
    fragment.querySelector("strong").textContent = price(count * product.centimes);
    for (const button of fragment.querySelectorAll("button")) {
      const change = Number(button.dataset.change);
      const label = change === 1 ? "Ajouter une unité" : "Retirer une unité";
      button.setAttribute("aria-label", `${label} : ${product.name}`);
      button.disabled = change === 1 && count === 99;
      button.addEventListener("click", () => {
        changeQuantity(product.id, change);
        const row = cartItems.children[Math.min(index, cartItems.children.length - 1)];
        const equivalent = row?.querySelector(`button[data-change="${change}"]:enabled`);
        const next = equivalent ?? row?.querySelector("button:enabled") ?? byId("cart-empty").querySelector("button");
        next.focus();
      });
    }
    return fragment;
  }));
}

for (const filter of filters) {
  filter.addEventListener("click", () => {
    for (const button of filters) button.setAttribute("aria-pressed", String(button === filter));
    renderCatalogue(filter.dataset.category);
  });
}

function openCart() {
  checkoutFeedback.textContent = "";
  dialog.showModal();
  byId("cart-title").focus();
}

function showCall(state, title) {
  clearTimeout(finishedCallTimer);
  if (state !== "ringing") stopRinging();
  callIsland.dataset.state = state;
  callProcessing.hidden = true;
  callTitle.textContent = title;
  byId("call-incoming").hidden = state !== "ringing";
  callContent.hidden = false;
  if (!dialog.open) callContent.focus({ preventScroll: true });
  if (state === "finished") finishedCallTimer = setTimeout(dismissFinishedCall, finishedCallDurationMs);
}

function stopRinging() {
  ringtone.stop();
  clearTimeout(dialTimer);
  dialTimer = undefined;
}

function dismissFinishedCall() {
  const restoreFocus = callContent.contains(document.activeElement);
  callContent.hidden = true;
  callIsland.dataset.state = "idle";
  if (restoreFocus) byId("catalogue-nav-link").focus({ preventScroll: true });
  const nextOrderId = waitingCallOrders.shift();
  if (nextOrderId) startCallProcessing(nextOrderId);
}

function ringForOrder(orderId) {
  currentCallOrderId = orderId;
  byId("incoming-call-feedback").textContent = "";
  byId("active-call-feedback").textContent = "";
  for (const callOrder of document.querySelectorAll(".call-order")) {
    callOrder.textContent = `Commande ${orderId} ↗`;
    callOrder.href = `historique.html?commande=${encodeURIComponent(orderId)}`;
  }
  showCall("ringing", "Resolve vous appelle");
  ringtone.start("incoming");
}

function scheduleCall(orderId) {
  if (callIsland.dataset.state === "idle") startCallProcessing(orderId);
  else waitingCallOrders.push(orderId);
}

function startCallProcessing(orderId) {
  expandCallIsland(false);
  callIsland.dataset.state = "processing";
  callContent.hidden = true;
  callProcessing.hidden = false;
  setTimeout(() => ringForOrder(orderId), incomingCallDelayMs);
}

async function performCallAction(action, onSuccess) {
  if (updatingCall) return;
  stopRinging();
  updatingCall = true;
  let feedback = byId(activeCall.open ? "active-call-feedback" : "incoming-call-feedback");
  const buttons = [byId("call-answer"), byId("call-decline"), byId("call-hangup")];
  for (const button of buttons) button.disabled = true;
  feedback.textContent = "";
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(currentCallOrderId)}/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      if (response.status === 404 || (!activeCall.open && response.status === 409)) {
        if (activeCall.open) {
          stopCallAudio();
          activeCall.close();
        }
        showCall("finished", "Appel indisponible");
        feedback = byId("incoming-call-feedback");
      }
      const { message } = await response.json();
      feedback.textContent = message || "Impossible de mettre à jour l’appel. Réessayez.";
      return;
    }
    onSuccess();
  } catch {
    feedback.textContent = "Impossible de mettre à jour l’appel. Réessayez.";
  } finally {
    updatingCall = false;
    for (const button of buttons) button.disabled = false;
  }
}

function endActiveCall() {
  stopCallAudio();
  return performCallAction("hangup", () => {
    activeCall.close();
    showCall("finished", "Appel terminé");
  });
}

/** The customer dialling in: ring the line for a moment, then connect. */
function callSupport() {
  if (!supportOrderId || callIsland.dataset.state !== "idle" || activeCall.open || dialTimer) return;
  expandCallIsland(false);
  currentCallOrderId = supportOrderId;
  for (const callOrder of document.querySelectorAll(".call-order")) {
    callOrder.textContent = `Commande ${supportOrderId} ↗`;
    callOrder.href = `historique.html?commande=${encodeURIComponent(supportOrderId)}`;
  }
  byId("active-call-feedback").textContent = "";
  byId("call-transcript").hidden = true;
  byId("call-audio-retry").hidden = true;
  byId("active-call-status").textContent = "Sonnerie…";
  activeCall.showModal();
  callContent.hidden = true;
  callIsland.dataset.state = "active";
  byId("active-call-title").focus({ preventScroll: true });
  ringtone.start("dialing");
  dialTimer = setTimeout(() => {
    dialTimer = undefined;
    ringtone.stop();
    performCallAction("call", startCallAudio);
  }, dialToneMs);
}

function startCallAudio() {
  const status = byId("active-call-status");
  const feedback = byId("active-call-feedback");
  const transcript = byId("call-transcript");
  const retry = byId("call-audio-retry");
  status.textContent = "Connexion du micro…";
  feedback.textContent = "";
  transcript.hidden = true;
  retry.hidden = true;
  const showListening = () => {
    status.textContent = audioCall.confirmed ? "Commande confirmée · Micro ouvert" : "Appel en cours · Micro ouvert";
  };
  audioCall = new CallAudio(currentCallOrderId, (event) => {
    if (event.type === "agent.speaking") status.textContent = event.kind === "filler" ? "Resolve AI vérifie…" : "Resolve AI parle…";
    if (event.type === "audio.ready" || event.type === "agent.listening") showListening();
    if (event.type === "audio.speech_started") {
      status.textContent = "Resolve AI vous écoute…";
      feedback.textContent = "";
    }
    if (event.type === "audio.transcribing") status.textContent = "Transcription en cours…";
    if (event.type === "audio.no_transcript") {
      showListening();
      feedback.textContent = "Votre réponse n’a pas été comprise. Vous pouvez la répéter.";
    }
    if (event.type === "audio.busy") {
      showListening();
      feedback.textContent = "Transcription en cours. Patientez un instant avant de répéter.";
    }

    if (event.type === "audio.waiting") {
      feedback.textContent = "Aucune voix détectée. Vérifiez le micro sélectionné, puis réessayez.";
    }
    if (event.type === "agent.thinking") {
      status.textContent = "Resolve AI réfléchit…";
      feedback.textContent = "";
    }
    if (event.type === "agent.error") feedback.textContent = event.message;
    if (event.type === "order.confirmed") {
      status.textContent = "Commande confirmée";
      feedback.textContent = "";
    }
    if (event.type === "agent.ended") {
      stopCallAudio();
      // The server could not record the hang-up. The action is safe to repeat,
      // so settle the stored call state from here.
      if (event.settled === false) performCallAction("hangup", () => {});
      activeCall.close();
      showCall("finished", "Appel terminé");
    }
    if (event.type === "order.confirmation_failed") {
      feedback.textContent = "Impossible de confirmer la commande. Vous pouvez réessayer.";
    }
    if (event.type === "transcript.final") {
      transcript.textContent = event.text;
      transcript.hidden = false;
    }
  }, (message, confirmed) => {
    status.textContent = confirmed ? "Commande confirmée" : "Micro coupé";
    feedback.textContent = message;
    retry.hidden = false;
  });
  audioCall.start();
}

function stopCallAudio() {
  audioCall?.stop();
  audioCall = undefined;
  byId("active-call-status").textContent = "Micro coupé";
  byId("call-audio-retry").hidden = false;
}

byId("call-answer").addEventListener("click", () => performCallAction("answer", () => {
  activeCall.showModal();
  callContent.hidden = true;
  callIsland.dataset.state = "active";
  byId("active-call-title").focus({ preventScroll: true });
  startCallAudio();
}));
byId("call-audio-retry").addEventListener("click", startCallAudio);
function expandCallIsland(expanded) {
  callIsland.dataset.expanded = String(expanded);
  callExpand.setAttribute("aria-expanded", String(expanded));
  callExpand.tabIndex = expanded ? -1 : 0;
}

callSignal.addEventListener("pointerenter", (event) => {
  if (event.pointerType === "mouse" && supportOrderId && callIsland.dataset.state === "idle") {
    expandCallIsland(true);
  }
});
callSignal.addEventListener("pointerleave", (event) => {
  if (event.pointerType === "mouse" && !callSignal.contains(document.activeElement)) expandCallIsland(false);
});
callSignal.addEventListener("focusout", (event) => {
  if (!callSignal.contains(event.relatedTarget) && !callSignal.matches(":hover")) expandCallIsland(false);
});
document.addEventListener("pointerdown", (event) => {
  if (!callSignal.contains(event.target)) expandCallIsland(false);
});
callSignal.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && callIsland.dataset.expanded === "true") {
    expandCallIsland(false);
    callExpand.focus();
  }
});
callExpand.addEventListener("click", () => {
  expandCallIsland(true);
  callDial.focus();
});
callDial.addEventListener("click", () => {
  ringtone.prime();
  callSupport();
});
byId("call-decline").addEventListener("click", () => performCallAction("decline", () => showCall("finished", "Appel refusé")));
byId("call-hangup").addEventListener("click", endActiveCall);
byId("active-call-order").addEventListener("click", (event) => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const destination = event.currentTarget.href;
  stopCallAudio();
  performCallAction("hangup", () => location.assign(destination));
});
activeCall.addEventListener("cancel", (event) => {
  event.preventDefault();
  endActiveCall();
});
window.addEventListener("pagehide", () => {
  stopRinging();
  if (activeCall.open) stopCallAudio();
});
cartTrigger.addEventListener("click", openCart);
dialog.addEventListener("cancel", (event) => {
  if (sendingOrder) event.preventDefault();
});

byId("cart-empty").querySelector("button").addEventListener("click", (event) => {
  event.preventDefault();
  dialog.close();
  byId("catalogue-title").focus();
});

for (const input of checkoutFields.querySelectorAll("input, textarea")) {
  input.addEventListener("input", () => {
    input.setCustomValidity("");
    checkoutFeedback.textContent = "";
  });
  input.addEventListener("invalid", () => {
    if (input.validity.valueMissing) input.setCustomValidity(input.dataset.required);
  });
}

function setSending(sending) {
  sendingOrder = sending;
  checkoutFields.disabled = sending;
  submitOrder.disabled = sending;
  closeCart.disabled = sending;
  byId("cart-body").inert = sending;
  dialog.querySelector(".cart-history-link").inert = sending;
  checkout.setAttribute("aria-busy", String(sending));
  submitOrder.firstChild.textContent = sending ? "Enregistrement… " : "Passer la commande ";
}

checkout.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (sendingOrder || !quantities.size) return;
  checkoutFeedback.textContent = "";
  const details = {};
  for (const input of checkoutFields.querySelectorAll("input, textarea")) {
    details[input.name] = input.value.trim();
    if (!details[input.name]) {
      input.setCustomValidity(input.dataset.required);
      input.reportValidity();
      return;
    }
  }
  if (location.protocol === "file:") {
    checkoutFeedback.textContent = "Ouvrez la boutique depuis le serveur Resolve pour commander.";
    return;
  }

  const items = products.filter(({ id }) => quantities.has(id))
    .map(({ id }) => ({ productId: id, quantity: quantities.get(id) }));
  const payload = { ...details, items };
  const signature = JSON.stringify(payload);

  ringtone.prime();
  setSending(true);
  try {
    if (signature !== lastAttempt?.signature) {
      lastAttempt = { signature, requestId: globalThis.crypto.randomUUID() };
    }
    const response = await fetch("/api/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, requestId: lastAttempt.requestId }),
      signal: AbortSignal.timeout(10000),
    });
    const { order, call, message } = await response.json();
    if (!response.ok) {
      checkoutFeedback.textContent = message || "La commande a échoué. Réessayez dans un instant.";
      return;
    }
    checkout.reset();
    quantities.clear();
    lastAttempt = undefined;
    saveCart();
    renderCart();
    dialog.close();
    setSupportOrder(order.orderId);
    if (call?.status === "ringing") scheduleCall(order.orderId);
  } catch {
    checkoutFeedback.textContent = "Impossible de vérifier l’enregistrement. Réessayez avec les mêmes informations.";
  } finally {
    setSending(false);
  }
});

function setSupportOrder(orderId) {
  supportOrderId = orderId;
  callIsland.dataset.dial = orderId ? "ready" : "unavailable";
  callExpand.disabled = !orderId;
}

async function findSupportOrder() {
  if (location.protocol === "file:") return;
  try {
    const response = await fetch("/api/orders", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) return;
    const { orders } = await response.json();
    if (orders.length) setSupportOrder(orders[0].orderId);
  } catch {
    // Without an order there is nothing to call about; the button stays hidden.
  }
}

renderCatalogue("all");
renderCart();
findSupportOrder();

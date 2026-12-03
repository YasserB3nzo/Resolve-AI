"use strict";

const { WebSocket, WebSocketServer } = require("ws");
const { readOwnerKey } = require("../middleware/order-session");
const decideWithGroq = require("./groq-agent");
const products = require("../catalogue");
const spokenNames = new Map(products.map(({ id, spokenName }) => [id, spokenName]));
const englishList = new Intl.ListFormat("en", { type: "conjunction" });
const digitWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const fillers = ["Okay, let me check that.", "I'm checking that for you now.", "Just give me a moment to verify that."];
const confirmation = "Thanks, your order is confirmed. Do you have any questions?";
const farewell = "Thanks for shopping with Resolve. Goodbye!";
const PLAYBACK_TIMEOUT_MS = 45000;

function spokenItems(order) {
  return order.items.map(({ productId, name, quantity }) => {
    const product = spokenNames.get(productId) || name;
    return quantity === 1 ? product : `${quantity} units of ${product}`;
  });
}

/** Which conversation this is: the agent calling to confirm, or the customer
 *  calling in with a question. */
function callMode(order) {
  if (order.call?.direction === "outbound") return "support";
  return order.status === "pending" ? "confirm" : "questions";
}

function greeting(order, items, mode) {
  if (mode === "support") return `Hi ${order.name}, thanks for calling Resolve. How can I help you today?`;
  if (mode === "questions") return "Your order is already confirmed. What would you like to know?";
  const digits = Array.from(order.orderId.slice(4), (digit) => digitWords[Number(digit)]).join(" ");
  return `Hey, we received your order. I'm here to confirm it. Is it for ${englishList.format(items)}, under order number ${digits}, for ${order.name}?`;
}

function attachVoiceGateway(server, orders) {
  const gateway = new WebSocketServer({ noServer: true, maxPayload: 6400 });
  const connectedOrders = new Set();
  const upstreamBase = process.env.VOICE_PIPELINE_URL || "ws://127.0.0.1:8001";
  const policyUrl = new URL("/policies/search", upstreamBase);
  policyUrl.protocol = policyUrl.protocol === "wss:" ? "https:" : "http:";

  async function searchPolicies(query, signal) {
    const response = await fetch(policyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query.slice(0, 1200) }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("policy_search_failed");
    }
    return (await response.json()).passages;
  }

  server.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const match = /^\/api\/voice\/(ORD-\d+)$/.exec(req.url);
    const ownerKey = readOwnerKey(req.headers.cookie);
    const allowedOrigin = [`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin);
    if (!match || !ownerKey || !allowedOrigin) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const [, orderId] = match;
    try {
      const order = await orders.activeCallOrder(ownerKey, orderId);
      if (!order) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      if (socket.destroyed) return;
      // Claim the order before yielding again so two upgrades cannot both pass.
      if (connectedOrders.has(orderId)) {
        socket.end("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n");
        return;
      }
      connectedOrders.add(orderId);
      let claimed = false;
      socket.once("close", () => { if (!claimed) connectedOrders.delete(orderId); });

      gateway.handleUpgrade(req, socket, head, (browser) => {
        claimed = true;
        const call = new AbortController();
        const items = spokenItems(order);
        const upstream = new WebSocket(new URL(`/audio/${orderId}`, upstreamBase), {
          handshakeTimeout: 5000,
          maxPayload: 4 * 1024 * 1024,
        });

        let mode = callMode(order);
        let confirmed = order.status === "confirmed";
        // The agent and the caller take turns: the browser closes the microphone
        // while the agent has the floor and reopens it on agent.listening.
        let phase = "greeting";
        let responseCounter = 0;
        let playing = null; // { id, settle, timer } for the reply currently being spoken
        let turn = null; // AbortController for the turn currently being worked on
        let fillerIndex = 0;
        let previousPolicyQuestion = "";
        let lastTurnId = 0;
        const history = [{
          role: "assistant",
          content: mode === "confirm"
            ? "I read back the details. Is this your order?"
            : "I greeted the customer and asked how I can help.",
        }];

        function send(socket, data, binary = false) {
          // Backpressure drops the frame. A wedged call is caught by the playback timeout.
          if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 256 * 1024) return;
          socket.send(data, { binary });
        }

        function sendEvent(socket, type, fields = {}) {
          send(socket, JSON.stringify({ type, ...fields }));
        }

        function settlePlayback(responseId, outcome) {
          if (!playing || playing.id !== responseId) return;
          const { settle, timer } = playing;
          playing = null;
          clearTimeout(timer);
          settle(outcome);
        }

        /** Speak one utterance, holding the floor. Resolves "finished" or "failed". */
        function speak(text, kind) {
          if (call.signal.aborted || browser.readyState !== WebSocket.OPEN) return Promise.resolve("failed");
          phase = "speaking";
          const id = ++responseCounter;
          return new Promise((settle) => {
            const timer = setTimeout(() => settlePlayback(id, "failed"), PLAYBACK_TIMEOUT_MS);
            playing = { id, settle, timer };
            sendEvent(browser, "agent.reply", { kind, responseId: id });
            sendEvent(upstream, "agent.reply", { text, responseId: id });
          });
        }

        function resumeListening() {
          phase = "listening";
          sendEvent(browser, "agent.listening");
        }

        /** Never leave the caller in silence: a reply that could not be played
         *  still has to hand the turn back, with an explanation. */
        function reportSpoken(outcome) {
          resumeListening();
          if (outcome !== "finished") {
            sendEvent(browser, "agent.error", { message: "La réponse audio n’a pas pu être lue. Réessayez." });
          }
        }

        function abandonCall() {
          call.abort();
          turn?.abort();
          if (playing) settlePlayback(playing.id, "failed");
          connectedOrders.delete(orderId);
        }

        browser.on("close", () => {
          abandonCall();
          if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
          else if (upstream.readyState === WebSocket.OPEN) upstream.close();
        });
        upstream.on("close", (code) => {
          if (browser.readyState === WebSocket.OPEN) browser.close(code === 1000 ? 1000 : 1011);
        });
        upstream.on("error", () => browser.close(1011));
        browser.on("error", () => browser.terminate());

        upstream.once("open", async () => {
          reportSpoken(await speak(greeting(order, items, mode), "greeting"));
        });

        browser.on("message", (data, isBinary) => {
          if (isBinary) {
            // The browser already closes the microphone while the agent speaks;
            // this is the server-side half of the same rule.
            if (phase === "listening") send(upstream, data, true);
            return;
          }
          let event;
          try {
            event = JSON.parse(data.toString());
          } catch {
            return;
          }
          if (event?.type === "playback.finished" && Number.isSafeInteger(event.responseId)) {
            sendEvent(upstream, "playback.finished", { responseId: event.responseId });
            settlePlayback(event.responseId, "finished");
          }
        });

        upstream.on("message", async (data, isBinary) => {
          if (isBinary) {
            send(browser, data, true);
            return;
          }
          let event;
          try {
            event = JSON.parse(data);
          } catch {
            return;
          }

          if (event?.type !== "transcript.final") {
            if (event?.type === "audio.ready" && confirmed) sendEvent(browser, "order.confirmed");
            // Nothing the caller did while the agent held the floor is theirs.
            if (phase !== "listening" &&
              ["audio.speech_started", "audio.transcribing", "audio.no_transcript", "audio.busy"].includes(event?.type)) return;
            send(browser, data);
            return;
          }

          if (phase !== "listening" || call.signal.aborted || browser.readyState !== WebSocket.OPEN ||
            event.orderId !== orderId || !Number.isSafeInteger(event.turnId) || event.turnId <= lastTurnId ||
            typeof event.text !== "string" || !event.text.trim()) return;

          lastTurnId = event.turnId;
          phase = "thinking";
          turn?.abort();
          const controller = turn = new AbortController();
          const signal = AbortSignal.any([call.signal, controller.signal]);
          send(browser, data);
          sendEvent(browser, "agent.thinking");

          let passages = [];
          if (mode !== "confirm") {
            try {
              const followUp = previousPolicyQuestion && (
                /\b(that|those|the same)\b/i.test(event.text) ||
                (event.text.trim().split(/\s+/).length <= 5 && /^(and\b|what about\b|how much\b|how long\b)/i.test(event.text))
              );
              const query = followUp ? `${previousPolicyQuestion} ${event.text}` : event.text;
              passages = await searchPolicies(query, signal);
              if (passages.length) previousPolicyQuestion = query.slice(0, 400);
            } catch {
              // Groq can still ask for clarification or say it lacks policy information.
            }
          }
          if (signal.aborted) return;

          const closingRemark = /^\s*(?:no\b|nope\b|nah\b|(?:i(?:'m| am)\s+)?all set\b)/i.test(event.text);
          const asksQuestion = /\b(what|when|where|which|how|can you|do you|tell me)\b/i.test(event.text);
          const checkingPolicy = mode !== "confirm" && (asksQuestion || (passages.length && !closingRemark));
          const filler = checkingPolicy ? speak(fillers[fillerIndex++ % fillers.length], "filler") : null;

          let decision;
          try {
            decision = await decideWithGroq(items, history, event.text, signal, { mode, passages });
          } catch (error) {
            if (signal.aborted) return;
            await filler;
            resumeListening();
            sendEvent(browser, "agent.error", { message: error.message === "missing_credentials"
              ? "La clé API Groq doit être configurée sur le serveur."
              : "Le service de réponse ne répond pas. Réessayez dans un instant." });
            return;
          }
          await filler;
          if (signal.aborted || browser.readyState !== WebSocket.OPEN) return;

          if (decision.action === "reply") {
            history.push({ role: "user", content: event.text }, { role: "assistant", content: decision.reply });
            if (history.length > 9) history.splice(1, 2);
            reportSpoken(await speak(decision.reply, "answer"));
            return;
          }

          if (decision.action === "end_call") {
            const spoken = await speak(farewell, "farewell");
            if (spoken !== "finished") return reportSpoken(spoken);
            // The agent has already said goodbye, so the call is over either way.
            // Retry the write once, then let the browser settle the stored state
            // rather than resuming a conversation that has ended.
            let settled = false;
            for (let attempt = 0; attempt < 2 && !settled; attempt++) {
              try {
                const result = await orders.updateCall(ownerKey, orderId, "hangup");
                settled = result.call?.status === "ended";
              } catch {
                // Fall through to the retry, then to the browser.
              }
            }
            sendEvent(browser, "agent.ended", { settled });
            browser.close(1000);
            return;
          }

          history.push({ role: "user", content: event.text });
          try {
            if (await orders.confirmActiveOrder(ownerKey, orderId)) {
              confirmed = true;
              mode = "questions";
              history.push({ role: "assistant", content: confirmation });
              if (history.length > 9) history.splice(1, 2);
              sendEvent(browser, "order.confirmed");
              reportSpoken(await speak(confirmation, "answer"));
              return;
            }
          } catch {
            // The order stays pending after a failed database update.
          }
          if (history.length > 9) history.splice(1, 2);
          resumeListening();
          sendEvent(browser, "order.confirmation_failed");
        });
      });
    } catch {
      connectedOrders.delete(orderId);
      socket.destroy();
    }
  });
}

module.exports = attachVoiceGateway;

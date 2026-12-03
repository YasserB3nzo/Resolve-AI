"use strict";

const { createHash, randomBytes } = require("node:crypto");

const cookieName = "resolve_order_session";

function sessionToken(cookies) {
  const cookie = cookies?.split(";").map((entry) => entry.trim())
    .find((entry) => entry.startsWith(cookieName + "="));
  const token = cookie?.slice(cookieName.length + 1);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : undefined;
}

function ownerKey(token) {
  return createHash("sha256").update(token).digest("hex");
}

function orderSession(req, res, next) {
  let token = sessionToken(req.headers.cookie);

  if (!token) {
    token = randomBytes(32).toString("hex");
    res.cookie(cookieName, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: req.secure,
      maxAge: 365 * 24 * 60 * 60 * 1000,
    });
  }

  req.orderOwnerKey = ownerKey(token);
  res.set("Cache-Control", "no-store");
  next();
}

module.exports = orderSession;
module.exports.readOwnerKey = (cookies) => {
  const token = sessionToken(cookies);
  return token && ownerKey(token);
};

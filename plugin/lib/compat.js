"use strict";

const { Buffer } = require("buffer");

/**
 * Concatenate an array of Buffer / Uint8Array chunks without relying on
 * Buffer.concat (which is not implemented in Komari's goja_nodejs buffer).
 */
function concatBytes(parts) {
  let total = 0;
  const views = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.length === 0) continue;
    const view = part instanceof Uint8Array ? part : Buffer.from(part);
    views.push(view);
    total += view.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < views.length; i++) {
    out.set(views[i], offset);
    offset += views[i].length;
  }
  return Buffer.from(out);
}

/**
 * Break a UTC Date into Alibaba Cloud CST (UTC+8) calendar components.
 */
function cstNowParts(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const cst = new Date(d.getTime() + 8 * 3600 * 1000);
  const year = cst.getUTCFullYear();
  const month = cst.getUTCMonth() + 1;
  const day = cst.getUTCDate();
  const hour = cst.getUTCHours();
  const minute = cst.getUTCMinutes();
  const mStr = String(month).padStart(2, "0");
  const dStr = String(day).padStart(2, "0");
  return {
    year,
    month,
    day,
    hour,
    minute,
    billingMonth: `${year}-${mStr}`,
    dateKey: `${year}-${mStr}-${dStr}`,
  };
}

/**
 * Format a UTC Date into Alibaba Cloud CST (UTC+8) billing month "YYYY-MM".
 */
function cdtBillingMonth(date) {
  return cstNowParts(date).billingMonth;
}

const MAX_COUNTER_RESET_VALUE = 64 * 1024 * 1024 * 1024;

/**
 * Compute non-negative counter delta between cumulative traffic samples,
 * mirroring Komari trafficledger/delta.go (uses uptime drops to detect OS reboot).
 */
function computeCounterDelta(current, previous, currentUptime, previousUptime) {
  const cur = Number(current);
  const prev = Number(previous);
  if (!Number.isFinite(cur) || !Number.isFinite(prev) || cur < 0 || prev < 0) {
    return 0;
  }
  const curUp = Number(currentUptime || 0);
  const prevUp = Number(previousUptime || 0);
  if (Number.isFinite(curUp) && Number.isFinite(prevUp) && curUp > 0 && prevUp > 0) {
    if (cur >= prev) {
      return Math.round(cur - prev);
    }
    if (prevUp > 5 && curUp < prevUp - 5) {
      return Math.round(cur);
    }
    return 0;
  }
  if (cur >= prev) {
    return Math.round(cur - prev);
  }
  if (cur > MAX_COUNTER_RESET_VALUE) {
    return 0;
  }
  return Math.round(cur);
}

/**
 * Format a UTC Date into ISO-8601 "YYYY-MM-DDTHH:mm:ssZ" (without millis)
 * required by Alibaba Cloud RPC v2 Timestamp parameter.
 */
function formatAliyunTimestamp(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const pad = (n) => String(n).padStart(2, "0");
  return (
    d.getUTCFullYear() +
    "-" +
    pad(d.getUTCMonth() + 1) +
    "-" +
    pad(d.getUTCDate()) +
    "T" +
    pad(d.getUTCHours()) +
    ":" +
    pad(d.getUTCMinutes()) +
    ":" +
    pad(d.getUTCSeconds()) +
    "Z"
  );
}

/**
 * Normalize an IP address string for equality matching (handles IPv4 and
 * compressed/expanded IPv6 addresses).
 */
function normalizeIP(ip) {
  if (!ip || typeof ip !== "string") return "";
  let value = ip.trim().toLowerCase();
  if (!value) return "";
  // Strip IPv6 zone index or brackets
  if (value.startsWith("[") && value.endsWith("]")) {
    value = value.slice(1, -1);
  }
  const pct = value.indexOf("%");
  if (pct !== -1) value = value.slice(0, pct);
  // Strip CIDR suffix if present
  const slash = value.indexOf("/");
  if (slash !== -1) value = value.slice(0, slash);

  if (value.indexOf(":") === -1) {
    // IPv4
    return value;
  }
  // Expand IPv6 into canonical 8x4 hex groups so "::1" matches "0000:...:0001"
  const halves = value.split("::");
  if (halves.length > 2) return value;
  let left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  let right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  // Handle IPv4-mapped IPv6 tail like ::ffff:1.2.3.4
  const lastRight = right.length > 0 ? right[right.length - 1] : left[left.length - 1];
  if (lastRight && lastRight.indexOf(".") !== -1) {
    const octets = lastRight.split(".").map((n) => parseInt(n, 10));
    if (octets.length === 4 && octets.every((n) => !Number.isNaN(n) && n >= 0 && n <= 255)) {
      const g1 = ((octets[0] << 8) | octets[1]).toString(16);
      const g2 = ((octets[2] << 8) | octets[3]).toString(16);
      if (right.length > 0) {
        right = right.slice(0, -1).concat([g1, g2]);
      } else {
        left = left.slice(0, -1).concat([g1, g2]);
      }
    }
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return value;
  const groups = left.concat(new Array(missing).fill("0")).concat(right);
  if (groups.length !== 8) return value;
  return groups.map((g) => g.padStart(4, "0")).join(":");
}

function roundTo(num, decimals) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const factor = Math.pow(10, decimals || 2);
  return Math.round(n * factor) / factor;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function maskAccessKeyId(ak) {
  const s = String(ak || "").trim();
  if (s.length <= 8) return s ? s.slice(0, 2) + "****" : "";
  return s.slice(0, 4) + "****" + s.slice(-4);
}

/**
 * Whether an instance's public traffic is metered by CDT.
 *   cdtMode "cdt"  -> always CDT
 *   cdtMode "none" -> never (fixed bandwidth)
 *   cdtMode "auto" -> by Aliyun InternetChargeType: PayByBandwidth = fixed bandwidth, else CDT
 */
function instanceUsesCdt(inst) {
  if (!inst) return false;
  if (inst.cdtMode === "cdt") return true;
  if (inst.cdtMode === "none") return false;
  return String(inst.internetChargeType || "") !== "PayByBandwidth";
}

module.exports = {
  concatBytes,
  cstNowParts,
  cdtBillingMonth,
  computeCounterDelta,
  formatAliyunTimestamp,
  normalizeIP,
  roundTo,
  sleep,
  maskAccessKeyId,
  instanceUsesCdt,
};

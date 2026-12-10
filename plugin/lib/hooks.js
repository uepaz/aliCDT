"use strict";

const GB_BYTES = 1024 * 1024 * 1024;

const NODE_LIST_METHODS = new Set([
  "common:getNodes",
  "getNodes",
  "public:getNodesInformation",
]);

const NODE_STATUS_METHODS = new Set([
  "common:getNodesLatestStatus",
  "getNodesLatestStatus",
]);

const RPC_HEADER = "x-ali-cdt-rpc";

/**
 * Classify a JSON-RPC method name into "nodes", "status", or null.
 * Intentionally ignores admin:* methods so Komari's admin node editor
 * continues to read and edit the original database values.
 */
function classifyRpcMethod(method) {
  const m = String(method || "").trim();
  if (!m) return null;
  if (NODE_LIST_METHODS.has(m)) return "nodes";
  if (NODE_STATUS_METHODS.has(m)) return "status";
  return null;
}

/**
 * Inspect an incoming JSON-RPC request body (single or batch) and return
 * a compact tag map for target methods, or null if none match.
 */
function extractRpcRequestTags(rawBody) {
  if (!rawBody || typeof rawBody !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch (_) {
    return null;
  }

  if (Array.isArray(parsed)) {
    const byId = {};
    let count = 0;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object") continue;
      const kind = classifyRpcMethod(item.method);
      if (kind && item.id !== undefined && item.id !== null) {
        byId[String(item.id)] = kind;
        count++;
      }
    }
    return count > 0 ? { batch: true, byId } : null;
  }

  if (parsed && typeof parsed === "object") {
    const kind = classifyRpcMethod(parsed.method);
    if (!kind) return null;
    return { batch: false, kind };
  }
  return null;
}

function patchClientNodeObject(node, overrideMap) {
  if (!node || typeof node !== "object") return false;
  const uuid = typeof node.uuid === "string" ? node.uuid : "";
  if (!uuid || !overrideMap[uuid]) return false;
  const ov = overrideMap[uuid];
  if (!ov.limitBytes || ov.limitBytes <= 0) return false;
  let changed = false;
  if (node.traffic_limit !== ov.limitBytes) {
    node.traffic_limit = ov.limitBytes;
    changed = true;
  }
  if (node.traffic_limit_type !== "up") {
    node.traffic_limit_type = "up";
    changed = true;
  }
  return changed;
}

function patchNodesResult(result, overrideMap) {
  if (!result || typeof result !== "object") return false;
  let changed = false;
  if (Array.isArray(result)) {
    for (let i = 0; i < result.length; i++) {
      if (patchClientNodeObject(result[i], overrideMap)) changed = true;
    }
    return changed;
  }
  if (typeof result.uuid === "string") {
    return patchClientNodeObject(result, overrideMap);
  }
  const keys = Object.keys(result);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const item = result[k];
    if (!item || typeof item !== "object") continue;
    if (!item.uuid && overrideMap[k]) {
      const ov = overrideMap[k];
      if (ov.limitBytes > 0) {
        item.traffic_limit = ov.limitBytes;
        item.traffic_limit_type = "up";
        changed = true;
      }
    } else if (patchClientNodeObject(item, overrideMap)) {
      changed = true;
    }
  }
  return changed;
}

function patchStatusRecord(record, uuid, overrideMap) {
  if (!record || typeof record !== "object") return false;
  const key = uuid || (typeof record.client === "string" ? record.client : "");
  if (!key || !overrideMap[key]) return false;
  const ov = overrideMap[key];
  if (!ov.hasTrafficData) return false;
  let changed = false;
  if (typeof record.net_total_up === "number" || "net_total_up" in record) {
    if (record.net_total_up !== ov.usedBytes) {
      record.net_total_up = ov.usedBytes;
      changed = true;
    }
  }
  if (record.network && typeof record.network === "object") {
    if (record.network.totalUp !== ov.usedBytes) {
      record.network.totalUp = ov.usedBytes;
      changed = true;
    }
  }
  return changed;
}

function patchStatusResult(result, overrideMap) {
  if (!result || typeof result !== "object") return false;
  let changed = false;
  if (typeof result.client === "string" || "net_total_up" in result) {
    return patchStatusRecord(result, result.client, overrideMap);
  }
  const keys = Object.keys(result);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (patchStatusRecord(result[k], k, overrideMap)) {
      changed = true;
    }
  }
  return changed;
}

function patchRpcEnvelope(envelope, kind, overrideMap, onObserveStatus) {
  if (!envelope || typeof envelope !== "object" || envelope.error) return false;
  if (envelope.result === undefined || envelope.result === null) return false;
  if (kind === "nodes") {
    return overrideMap ? patchNodesResult(envelope.result, overrideMap) : false;
  }
  if (kind === "status") {
    if (typeof onObserveStatus === "function") {
      observeRpcStatusResult(envelope.result, onObserveStatus);
    }
    return overrideMap ? patchStatusResult(envelope.result, overrideMap) : false;
  }
  return false;
}

function observeRpcStatusResult(result, onObserveStatus) {
  if (!result || typeof result !== "object") return;
  if (typeof result.client === "string" || "net_total_up" in result) {
    if (typeof result.client === "string" && result.client) {
      const single = {};
      single[result.client] = result;
      onObserveStatus(single);
    }
    return;
  }
  onObserveStatus(result);
}

/**
 * Patch REST GET /api/nodes response body.
 * Returns modified JSON string, or null if unchanged.
 */
function patchRestNodesBody(rawBody, overrideMap) {
  if (!rawBody || typeof rawBody !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch (_) {
    return null;
  }
  let changed = false;
  if (Array.isArray(parsed)) {
    changed = patchNodesResult(parsed, overrideMap);
  } else if (parsed && typeof parsed === "object" && parsed.data) {
    changed = patchNodesResult(parsed.data, overrideMap);
  }
  return changed ? JSON.stringify(parsed) : null;
}

/**
 * Patch HTTP POST /api/rpc2 response body using the tags saved by the request hook.
 * Returns modified JSON string, or null if unchanged.
 */
function patchHttpRpcResponseBody(rawBody, tagInfo, overrideMapOrGetter, onObserveStatus) {
  if (!rawBody || typeof rawBody !== "string" || !tagInfo) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawBody);
  } catch (_) {
    return null;
  }

  const resolveOverrides = () =>
    typeof overrideMapOrGetter === "function" ? overrideMapOrGetter() : overrideMapOrGetter;

  let changed = false;
  if (Array.isArray(parsed)) {
    const byId = tagInfo.byId || {};
    if (typeof onObserveStatus === "function") {
      for (let i = 0; i < parsed.length; i++) {
        const item = parsed[i];
        if (!item || typeof item !== "object" || item.error || !item.result) continue;
        const kind = item.id !== undefined && item.id !== null ? byId[String(item.id)] : null;
        if (kind === "status") {
          observeRpcStatusResult(item.result, onObserveStatus);
        }
      }
    }
    const overrideMap = resolveOverrides();
    if (!overrideMap) return null;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!item || typeof item !== "object") continue;
      const kind = item.id !== undefined && item.id !== null ? byId[String(item.id)] : null;
      if (kind && patchRpcEnvelope(item, kind, overrideMap)) {
        changed = true;
      }
    }
  } else if (parsed && typeof parsed === "object") {
    const kind = tagInfo.batch
      ? parsed.id !== undefined && parsed.id !== null
        ? (tagInfo.byId || {})[String(parsed.id)]
        : null
      : tagInfo.kind;
    if (kind === "status" && typeof onObserveStatus === "function" && !parsed.error && parsed.result) {
      observeRpcStatusResult(parsed.result, onObserveStatus);
    }
    const overrideMap = resolveOverrides();
    if (!overrideMap) return null;
    if (kind && patchRpcEnvelope(parsed, kind, overrideMap)) {
      changed = true;
    }
  }

  return changed ? JSON.stringify(parsed) : null;
}

/**
 * Patch WebSocket /api/clients outbound JSON frame.
 * Shape: { status: "success", data: { online: [...], data: { [uuid]: { network: { totalUp, totalDown }, uptime } } } }
 */
function patchClientsWsFrame(rawData, overrideMapOrGetter, onObserveStatus) {
  if (!rawData || typeof rawData !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(rawData);
  } catch (_) {
    return null;
  }
  const map = parsed && parsed.data && parsed.data.data;
  if (!map || typeof map !== "object") return null;

  if (typeof onObserveStatus === "function") {
    onObserveStatus(map);
  }

  const overrideMap =
    typeof overrideMapOrGetter === "function" ? overrideMapOrGetter() : overrideMapOrGetter;
  if (!overrideMap) return null;

  let changed = false;
  const uuids = Object.keys(overrideMap);
  for (let i = 0; i < uuids.length; i++) {
    const uuid = uuids[i];
    const report = map[uuid];
    if (!report || typeof report !== "object") continue;
    if (patchStatusRecord(report, uuid, overrideMap)) {
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : null;
}

/**
 * Register all HTTP & WebSocket hooks on Komari's `server` module so that
 * bound nodes transparently show Aliyun CDT traffic/limit in every theme's
 * native traffic quota UI while feeding live Agent deltas into the shared pool.
 */
function registerTrafficReplaceHooks(server, getOverrides, onObserveStatus) {
  if (!server || typeof server.hook !== "function") return;

  // 1. REST GET /api/nodes -> override traffic_limit & traffic_limit_type
  server.hook("response", "GET /api/nodes", (_req, res) => {
    if (!res || res.statusCode >= 400) return;
    const overrides = getOverrides();
    if (!overrides) return;
    const patched = patchRestNodesBody(res.body, overrides);
    if (patched !== null) {
      res.body = patched;
    }
  });

  // 2. HTTP POST /api/rpc2 -> tag public/common node & status calls in request, rewrite in response
  server.hook("request", "POST /api/rpc2", (req) => {
    const overrides = getOverrides();
    if (!overrides) return;
    const tags = extractRpcRequestTags(req && req.body);
    if (tags && req.headers) {
      req.headers[RPC_HEADER] = JSON.stringify(tags);
    }
  });

  server.hook("response", "POST /api/rpc2", (req, res) => {
    if (!res || res.statusCode >= 400) return;
    const rawHeader = req && req.headers && req.headers[RPC_HEADER];
    if (!rawHeader) return;
    let tagInfo = null;
    try {
      tagInfo = JSON.parse(Array.isArray(rawHeader) ? rawHeader[0] : String(rawHeader));
    } catch (_) {
      return;
    }
    const patched = patchHttpRpcResponseBody(res.body, tagInfo, getOverrides, onObserveStatus);
    if (patched !== null) {
      res.body = patched;
    }
  });

  // 3. WebSocket /api/clients -> observe real Agent upload counters, then override report.network.totalUp
  server.hook("wsSend", "/api/clients", (_ctx, msg) => {
    if (!msg || msg.type !== 1 || typeof msg.data !== "string") return;
    const patched = patchClientsWsFrame(msg.data, getOverrides, onObserveStatus);
    if (patched !== null) {
      return { data: patched };
    }
  });

  // 4. WebSocket /api/rpc2 -> track target RPC request IDs per connection and rewrite responses
  const wsPending = new Map(); // connId -> Map(reqId -> kind)

  server.hook("wsMessage", "/api/rpc2", (ctx, msg) => {
    if (!ctx || !msg || msg.type !== 1 || typeof msg.data !== "string") return;
    const overrides = getOverrides();
    if (!overrides) return;
    let parsed;
    try {
      parsed = JSON.parse(msg.data);
    } catch (_) {
      return;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      const kind = classifyRpcMethod(item.method);
      if (!kind || item.id === undefined || item.id === null) continue;
      let connMap = wsPending.get(ctx.connId);
      if (!connMap) {
        connMap = new Map();
        wsPending.set(ctx.connId, connMap);
      }
      if (connMap.size > 200) {
        const firstKey = connMap.keys().next().value;
        if (firstKey !== undefined) connMap.delete(firstKey);
      }
      connMap.set(String(item.id), kind);
    }
  });

  server.hook("wsSend", "/api/rpc2", (ctx, msg) => {
    if (!ctx || !msg || msg.type !== 1 || typeof msg.data !== "string") return;
    const connMap = wsPending.get(ctx.connId);
    if (!connMap || connMap.size === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(msg.data);
    } catch (_) {
      return;
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const matched = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== "object") continue;
      if (item.id === undefined || item.id === null) continue;
      const idStr = String(item.id);
      const kind = connMap.get(idStr);
      if (!kind) continue;
      connMap.delete(idStr);
      matched.push({ item, kind });
      if (kind === "status" && typeof onObserveStatus === "function" && !item.error && item.result) {
        observeRpcStatusResult(item.result, onObserveStatus);
      }
    }
    if (matched.length === 0) return;
    const overrides = getOverrides();
    if (!overrides) {
      connMap.clear();
      return;
    }
    let changed = false;
    for (let i = 0; i < matched.length; i++) {
      if (patchRpcEnvelope(matched[i].item, matched[i].kind, overrides)) {
        changed = true;
      }
    }
    if (changed) {
      return { data: JSON.stringify(parsed) };
    }
  });

  server.hook("wsClose", "/api/rpc2", (ctx) => {
    if (ctx && ctx.connId) {
      wsPending.delete(ctx.connId);
    }
  });
}

module.exports = {
  GB_BYTES,
  RPC_HEADER,
  classifyRpcMethod,
  extractRpcRequestTags,
  patchRestNodesBody,
  patchHttpRpcResponseBody,
  patchClientsWsFrame,
  registerTrafficReplaceHooks,
};

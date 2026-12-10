"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  GB_BYTES,
  RPC_HEADER,
  extractRpcRequestTags,
  patchRestNodesBody,
  patchHttpRpcResponseBody,
  patchClientsWsFrame,
  registerTrafficReplaceHooks,
} = require("../plugin/lib/hooks");

const SAMPLE_OVERRIDES = {
  "node-cn": {
    usedBytes: 12345678,
    limitBytes: 20 * GB_BYTES,
    hasTrafficData: true,
  },
  "node-hk": {
    usedBytes: 50 * GB_BYTES,
    limitBytes: 200 * GB_BYTES,
    hasTrafficData: true,
  },
};

test("patchRestNodesBody overrides bound nodes traffic_limit and traffic_limit_type to up", () => {
  const input = JSON.stringify({
    status: "success",
    data: [
      { uuid: "node-cn", name: "CN", traffic_limit: 0, traffic_limit_type: "max" },
      { uuid: "node-other", name: "Other", traffic_limit: 1000, traffic_limit_type: "sum" },
    ],
  });
  const out = patchRestNodesBody(input, SAMPLE_OVERRIDES);
  assert.ok(out);
  const parsed = JSON.parse(out);
  assert.equal(parsed.data[0].traffic_limit, 20 * GB_BYTES);
  assert.equal(parsed.data[0].traffic_limit_type, "up");
  assert.equal(parsed.data[1].traffic_limit, 1000);
  assert.equal(parsed.data[1].traffic_limit_type, "sum");
});

test("extractRpcRequestTags ignores admin:* methods and tags common/public node and status methods", () => {
  assert.equal(
    extractRpcRequestTags(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "admin:listClients" })),
    null
  );
  assert.deepEqual(
    extractRpcRequestTags(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "common:getNodes" })),
    { batch: false, kind: "nodes" }
  );
  assert.deepEqual(
    extractRpcRequestTags(
      JSON.stringify([
        { jsonrpc: "2.0", id: "a", method: "common:getNodes" },
        { jsonrpc: "2.0", id: "b", method: "common:getNodesLatestStatus" },
        { jsonrpc: "2.0", id: "c", method: "admin:listClients" },
      ])
    ),
    { batch: true, byId: { a: "nodes", b: "status" } }
  );
});

test("patchHttpRpcResponseBody patches batch getNodes and getNodesLatestStatus responses", () => {
  const tags = { batch: true, byId: { a: "nodes", b: "status" } };
  const body = JSON.stringify([
    {
      jsonrpc: "2.0",
      id: "a",
      result: {
        "node-cn": { uuid: "node-cn", traffic_limit: 0, traffic_limit_type: "max" },
        "node-other": { uuid: "node-other", traffic_limit: 500, traffic_limit_type: "sum" },
      },
    },
    {
      jsonrpc: "2.0",
      id: "b",
      result: {
        "node-cn": { client: "node-cn", net_total_up: 99999999, net_total_down: 55555 },
        "node-other": { client: "node-other", net_total_up: 123, net_total_down: 456 },
      },
    },
    {
      jsonrpc: "2.0",
      id: "c",
      result: [{ uuid: "node-cn", traffic_limit: 111, token: "secret" }],
    },
  ]);

  const patched = patchHttpRpcResponseBody(body, tags, SAMPLE_OVERRIDES);
  assert.ok(patched);
  const parsed = JSON.parse(patched);
  assert.equal(parsed[0].result["node-cn"].traffic_limit, 20 * GB_BYTES);
  assert.equal(parsed[0].result["node-cn"].traffic_limit_type, "up");
  assert.equal(parsed[0].result["node-other"].traffic_limit, 500);

  assert.equal(parsed[1].result["node-cn"].net_total_up, 12345678);
  assert.equal(parsed[1].result["node-cn"].net_total_down, 55555);
  assert.equal(parsed[1].result["node-other"].net_total_up, 123);

  // admin:listClients item (id: "c") was NOT tagged so it stays untouched
  assert.equal(parsed[2].result[0].traffic_limit, 111);
});

test("patchClientsWsFrame replaces network.totalUp for bound nodes while preserving totalDown", () => {
  const frame = JSON.stringify({
    status: "success",
    data: {
      online: ["node-cn", "node-other"],
      data: {
        "node-cn": { network: { up: 100, down: 200, totalUp: 35680000, totalDown: 22960000 } },
        "node-other": { network: { up: 10, down: 20, totalUp: 111, totalDown: 222 } },
      },
    },
  });

  const patched = patchClientsWsFrame(frame, SAMPLE_OVERRIDES);
  assert.ok(patched);
  const parsed = JSON.parse(patched);
  assert.equal(parsed.data.data["node-cn"].network.totalUp, 12345678);
  assert.equal(parsed.data.data["node-cn"].network.totalDown, 22960000);
  assert.equal(parsed.data.data["node-other"].network.totalUp, 111);
});

test("registerTrafficReplaceHooks wires HTTP and WebSocket /api/rpc2 & /api/clients hooks", () => {
  const hooks = [];
  const mockServer = {
    hook(kind, matcher, fn) {
      hooks.push({ kind, matcher, fn });
    },
  };

  let enabled = true;
  registerTrafficReplaceHooks(mockServer, () => (enabled ? SAMPLE_OVERRIDES : null));

  const findHook = (kind, matcher) => hooks.find((h) => h.kind === kind && h.matcher === matcher);

  // HTTP POST /api/rpc2 flow
  const reqHook = findHook("request", "POST /api/rpc2");
  const resHook = findHook("response", "POST /api/rpc2");
  assert.ok(reqHook && resHook);

  const req = {
    headers: {},
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "common:getNodesLatestStatus" }),
  };
  reqHook.fn(req);
  assert.ok(req.headers[RPC_HEADER]);

  const res = {
    statusCode: 200,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      result: { "node-hk": { client: "node-hk", net_total_up: 1, net_total_down: 2 } },
    }),
  };
  resHook.fn(req, res);
  assert.equal(JSON.parse(res.body).result["node-hk"].net_total_up, 50 * GB_BYTES);

  // WebSocket /api/rpc2 flow
  const wsMsg = findHook("wsMessage", "/api/rpc2");
  const wsSend = findHook("wsSend", "/api/rpc2");
  const wsClose = findHook("wsClose", "/api/rpc2");
  assert.ok(wsMsg && wsSend && wsClose);

  wsMsg.fn(
    { connId: "c1" },
    { type: 1, data: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "common:getNodes" }) }
  );
  const wsOut = wsSend.fn(
    { connId: "c1" },
    {
      type: 1,
      data: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        result: { "node-hk": { uuid: "node-hk", traffic_limit: 0, traffic_limit_type: "max" } },
      }),
    }
  );
  assert.ok(wsOut && wsOut.data);
  assert.equal(JSON.parse(wsOut.data).result["node-hk"].traffic_limit, 200 * GB_BYTES);
  wsClose.fn({ connId: "c1" });

  // Disabling returns undefined / leaves payloads untouched
  enabled = false;
  const wsClients = findHook("wsSend", "/api/clients");
  const untouched = wsClients.fn(
    { connId: "c2" },
    {
      type: 1,
      data: JSON.stringify({
        status: "success",
        data: { data: { "node-cn": { network: { totalUp: 999 } } } },
      }),
    }
  );
  assert.equal(untouched, undefined);
});

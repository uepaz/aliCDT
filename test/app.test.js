"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createPluginApp, ROUTE_PREFIX } = require("../plugin/lib/app");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ali-cdt-app-test-"));
}

function createMockServer(configOverrides) {
  const routes = new Map();
  const statics = [];
  const injects = [];
  const hooks = [];
  const crons = [];
  const rpcs = new Map();
  const notifications = [];

  const server = {
    route(method, routePath, handler) {
      routes.set(method.toUpperCase() + " " + routePath, handler);
    },
    static(mount, dir) {
      statics.push({ mount, dir });
    },
    injectHTML(head, body) {
      injects.push({ head, body });
    },
    hook(kind, matcher, fn) {
      hooks.push({ kind, matcher, fn });
    },
    cron(spec, fn) {
      crons.push({ spec, fn });
    },
    registerRPC(method, fn) {
      rpcs.set(method, fn);
    },
    async getConfig() {
      return Object.assign(
        {
          history_retention_days: 35,
          enable_alert_notification: true,
          default_alert_percent: 90,
          enable_frontend_inject: true,
        },
        configOverrides || {}
      );
    },
    async call(method, params) {
      if (method === "admin:listClients") {
        return [
          {
            uuid: "client-hk-1",
            name: "HK-Edge-01",
            ipv4: "47.242.1.10",
            ipv6: "",
            region: "HK",
            group: "Aliyun",
          },
        ];
      }
      if (method === "admin:sendNotification") {
        notifications.push(params);
        return null;
      }
      throw new Error("Unexpected RPC call: " + method);
    },
  };

  function invokeRoute(method, routePath, opts) {
    const key = method.toUpperCase() + " " + routePath;
    const handler = routes.get(key);
    assert.ok(handler, "Route not registered: " + key);
    return new Promise((resolve) => {
      const headers = {};
      let statusCode = 200;
      let bodyChunks = "";
      const res = {
        get statusCode() {
          return statusCode;
        },
        set statusCode(v) {
          statusCode = v;
        },
        setHeader(k, v) {
          headers[k.toLowerCase()] = v;
        },
        end(chunk) {
          if (chunk) bodyChunks += String(chunk);
          let json = null;
          try {
            json = JSON.parse(bodyChunks);
          } catch (_) {}
          resolve({ statusCode, headers, body: bodyChunks, json });
        },
      };
      const req = {
        method: method.toUpperCase(),
        url: routePath,
        headers: (opts && opts.headers) || {},
        query: (opts && opts.query) || {},
        body: opts && opts.body !== undefined
          ? typeof opts.body === "string"
            ? opts.body
            : JSON.stringify(opts.body)
          : "",
        context: (opts && opts.context) || {},
      };
      handler(req, res);
    });
  }

  return { server, routes, statics, injects, hooks, crons, rpcs, notifications, invokeRoute };
}

test("Plugin app enforces admin auth, handles account/discover/import/refresh/history, and injects frontend script", async () => {
  const dir = makeTempDir();
  try {
    const mock = createMockServer();
    const mockAliyun = {
      async discoverInstances() {
        return {
          regionsScanned: 2,
          instances: [
            {
              instanceId: "i-hk-001",
              name: "hk-prod",
              regionId: "cn-hongkong",
              status: "Running",
              publicIp: "47.242.1.10",
              publicIpv6: "",
            },
          ],
          errors: [],
        };
      },
      async getAccountTraffic() {
        const now = new Date();
        return {
          chinaGb: 0,
          chinaBytes: 0,
          internationalGb: 42.5,
          internationalBytes: Math.round(42.5 * 1024 * 1024 * 1024),
          billingMonth: now.toISOString().slice(0, 7),
          queriedAt: now.toISOString(),
        };
      },
      async describeInstancesInRegion(_ak, _sk, regionId, ids) {
        return ids.map((id) => ({
          instanceId: id,
          name: "hk-prod",
          regionId,
          status: "Running",
          publicIp: "47.242.1.10",
          publicIpv6: "2408:4000::10",
        }));
      },
      async lookupInstanceIpv6() {
        return "";
      },
    };

    const app = createPluginApp({
      server: mock.server,
      storageDir: dir,
      aliyun: mockAliyun,
      logger: { info() {}, warn() {}, error() {} },
    });
    await app.load();

    // Verify static mount, HTML inject, hooks, cron, and RPC registration
    assert.equal(mock.statics.length, 1);
    assert.equal(mock.statics[0].mount, ROUTE_PREFIX + "/assets");
    assert.equal(mock.injects.length, 1);
    assert.ok(mock.injects[0].body.includes(ROUTE_PREFIX + "/assets/inject.js"));
    assert.ok(mock.hooks.length >= 6);
    assert.equal(mock.crons.length, 1);
    assert.ok(mock.rpcs.has("plugin:aliCdtSummary"));

    // Non-admin request must be rejected with 401
    const unauth = await mock.invokeRoute("GET", ROUTE_PREFIX + "/admin/overview", {
      context: { role: "guest" },
    });
    assert.equal(unauth.statusCode, 401);

    const adminCtx = { role: "admin", principal: { type: "user", roles: ["admin"] } };

    // 1. Save account
    const accRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/accounts/save", {
      context: adminCtx,
      body: {
        name: "Prod Aliyun",
        accessKeyId: "LTAI5tTestKey0001",
        accessKeySecret: "secret-xyz",
        siteType: "china",
      },
    });
    assert.equal(accRes.statusCode, 200);
    assert.equal(accRes.json.ok, true);
    const accountId = accRes.json.data.id;

    // 2. Discover ECS and verify automatic Komari IPv4 match suggestion
    const discRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/accounts/discover", {
      context: adminCtx,
      body: { accountId },
    });
    assert.equal(discRes.statusCode, 200);
    assert.equal(discRes.json.data.instances.length, 1);
    assert.equal(discRes.json.data.instances[0].suggestedClientUuid, "client-hk-1");
    assert.equal(discRes.json.data.instances[0].suggestedMatchType, "ipv4");

    // 3. Batch import with binding (skip background refresh so we test explicit refresh)
    const impRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/instances/import", {
      context: adminCtx,
      body: {
        accountId,
        refreshAfter: false,
        instances: [
          {
            regionId: "cn-hongkong",
            instanceId: "i-hk-001",
            name: "hk-prod",
            maxTrafficGb: 200,
            komariClientUuid: "client-hk-1",
            publicIp: "47.242.1.10",
            status: "Running",
          },
        ],
      },
    });
    assert.equal(impRes.statusCode, 200);
    assert.equal(impRes.json.data.count, 1);

    // 4. Refresh traffic & ECS status
    const refRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/refresh", {
      context: adminCtx,
      body: {},
    });
    assert.equal(refRes.statusCode, 200);
    assert.equal(refRes.json.data.errors.length, 0);

    // 5. Verify overview, history, and public bindings endpoint
    const ovRes = await mock.invokeRoute("GET", ROUTE_PREFIX + "/admin/overview", {
      context: adminCtx,
    });
    assert.equal(ovRes.statusCode, 200);
    assert.equal(ovRes.json.data.summary.internationalUsedGb, 42.5);
    assert.equal(ovRes.json.data.instances[0].publicIpv6, "2408:4000::10");
    assert.equal(ovRes.json.data.instances[0].komariClientName, "HK-Edge-01");

    const histRes = await mock.invokeRoute("GET", ROUTE_PREFIX + "/admin/history", {
      context: adminCtx,
      query: { pool_key: accountId + ":international", hours: "0" },
    });
    assert.equal(histRes.statusCode, 200);
    assert.equal(histRes.json.data.points.length, 1);
    assert.equal(histRes.json.data.points[0].usedGb, 42.5);

    const pubRes = await mock.invokeRoute("GET", ROUTE_PREFIX + "/public/bindings", {
      context: {},
    });
    assert.equal(pubRes.statusCode, 200);
    assert.equal(pubRes.json.enabled, true);
    assert.equal(pubRes.json.bindings["client-hk-1"].clientName, "HK-Edge-01");
    assert.equal(pubRes.json.bindings["client-hk-1"].usedGb, 42.5);
    assert.equal(pubRes.json.bindings["client-hk-1"].limitGb, 200);

    // 6. Verify backend hooks replace native traffic quota on /api/nodes and WS /api/clients
    const nodesHook = mock.hooks.find((h) => h.kind === "response" && h.matcher === "GET /api/nodes");
    const fakeNodesRes = {
      statusCode: 200,
      body: JSON.stringify({
        status: "success",
        data: [{ uuid: "client-hk-1", traffic_limit: 0, traffic_limit_type: "max" }],
      }),
    };
    nodesHook.fn({}, fakeNodesRes);
    const patchedNodes = JSON.parse(fakeNodesRes.body);
    assert.equal(patchedNodes.data[0].traffic_limit, 200 * 1024 * 1024 * 1024);
    assert.equal(patchedNodes.data[0].traffic_limit_type, "up");

    const wsClientsHook = mock.hooks.find((h) => h.kind === "wsSend" && h.matcher === "/api/clients");
    const wsOut = wsClientsHook.fn(
      { connId: "ws-1" },
      {
        type: 1,
        data: JSON.stringify({
          status: "success",
          data: {
            online: ["client-hk-1"],
            data: { "client-hk-1": { network: { totalUp: 12345, totalDown: 67890 } } },
          },
        }),
      }
    );
    const patchedWs = JSON.parse(wsOut.data);
    assert.equal(patchedWs.data.data["client-hk-1"].network.totalUp, Math.round(42.5 * 1024 * 1024 * 1024));
    assert.equal(patchedWs.data.data["client-hk-1"].network.totalDown, 67890);

    // 7. Verify settings update via admin API immediately affects public bindings & hooks
    const saveSettingsRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/settings", {
      context: adminCtx,
      body: {
        history_retention_days: 60,
        enable_alert_notification: false,
        default_alert_percent: 85,
        enable_frontend_inject: false,
      },
    });
    assert.equal(saveSettingsRes.statusCode, 200);
    assert.equal(saveSettingsRes.json.config.poll_interval_minutes, undefined);
    assert.equal(saveSettingsRes.json.config.history_retention_days, 60);
    assert.equal(saveSettingsRes.json.config.enable_alert_notification, false);
    assert.equal(saveSettingsRes.json.config.default_alert_percent, 85);
    assert.equal(saveSettingsRes.json.config.enable_frontend_inject, false);

    const pubDisabledRes = await mock.invokeRoute("GET", ROUTE_PREFIX + "/public/bindings", {
      context: {},
    });
    assert.equal(pubDisabledRes.statusCode, 200);
    assert.equal(pubDisabledRes.json.enabled, false);
    assert.deepEqual(pubDisabledRes.json.bindings, {});

    const fakeNodesResDisabled = {
      statusCode: 200,
      body: JSON.stringify({
        status: "success",
        data: [{ uuid: "client-hk-1", traffic_limit: 0, traffic_limit_type: "max" }],
      }),
    };
    nodesHook.fn({}, fakeNodesResDisabled);
    const untouchedNodes = JSON.parse(fakeNodesResDisabled.body);
    assert.equal(untouchedNodes.data[0].traffic_limit, 0);
    assert.equal(untouchedNodes.data[0].traffic_limit_type, "max");

    // RPC helper also works
    const rpcSummary = mock.rpcs.get("plugin:aliCdtSummary")();
    assert.equal(rpcSummary.bindings["client-hk-1"].usedGb, 42.5);

    app.unload();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Account creation syncs baseline, shared pool folds multi-node Agent deltas live, and daily 00:01 CST re-aligns", async () => {
  const dir = makeTempDir();
  try {
    const GB = 1024 * 1024 * 1024;
    const MB = 1024 * 1024;
    let fakeNow = new Date("2026-12-11T00:00:30+08:00");
    let aliyunTrafficCalls = 0;
    let aliyunIntlBytes = 10 * GB;

    const latestStatus = {
      "node-a": { client: "node-a", net_total_up: 500 * MB, uptime: 3600 },
      "node-b": { client: "node-b", net_total_up: 200 * MB, uptime: 7200 },
    };

    const mock = createMockServer();
    const origCall = mock.server.call;
    mock.server.call = async (method, params) => {
      if (method === "admin:listClients") {
        return [
          { uuid: "node-a", name: "HK-A", ipv4: "47.1.1.1", ipv6: "" },
          { uuid: "node-b", name: "SG-B", ipv4: "47.2.2.2", ipv6: "" },
        ];
      }
      if (method === "common:getNodesLatestStatus") {
        return JSON.parse(JSON.stringify(latestStatus));
      }
      return origCall(method, params);
    };

    const mockAliyun = {
      async getAccountTraffic() {
        aliyunTrafficCalls++;
        return {
          chinaGb: 0,
          chinaBytes: 0,
          internationalGb: aliyunIntlBytes / GB,
          internationalBytes: aliyunIntlBytes,
          billingMonth: "2026-12",
          queriedAt: fakeNow.toISOString(),
        };
      },
      async describeInstancesInRegion(_ak, _sk, regionId, ids) {
        return ids.map((id) => ({
          instanceId: id,
          name: id,
          regionId,
          status: "Running",
          publicIp: id === "i-hk-a" ? "47.1.1.1" : "47.2.2.2",
          publicIpv6: "",
        }));
      },
      async lookupInstanceIpv6() {
        return "";
      },
    };

    const app = createPluginApp({
      server: mock.server,
      storageDir: dir,
      aliyun: mockAliyun,
      logger: { info() {}, warn() {}, error() {} },
      now: () => fakeNow,
    });
    await app.load();

    const adminCtx = { role: "admin", principal: { type: "user", roles: ["admin"] } };

    // 1. Adding account immediately syncs real Aliyun baseline (10 GB)
    const accRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/accounts/save", {
      context: adminCtx,
      body: {
        name: "Shared Pool Acc",
        accessKeyId: "LTAI5tSharedPoolTest",
        accessKeySecret: "secret-shared",
        siteType: "china",
      },
    });
    assert.equal(accRes.statusCode, 200);
    assert.equal(accRes.json.data.synced, true);
    assert.equal(aliyunTrafficCalls, 1);
    const accountId = accRes.json.data.id;

    // 2. Import two ECS sharing the same international CDT pool; pre-existing Agent traffic (500MB + 200MB)
    //    must be captured as baseline ONLY and NOT added to the 10 GB Aliyun baseline!
    const impRes = await mock.invokeRoute("POST", ROUTE_PREFIX + "/admin/instances/import", {
      context: adminCtx,
      body: {
        accountId,
        instances: [
          {
            regionId: "cn-hongkong",
            instanceId: "i-hk-a",
            name: "HK-A",
            maxTrafficGb: 200,
            komariClientUuid: "node-a",
          },
          {
            regionId: "ap-southeast-1",
            instanceId: "i-sg-b",
            name: "SG-B",
            maxTrafficGb: 200,
            komariClientUuid: "node-b",
          },
        ],
      },
    });
    assert.equal(impRes.statusCode, 200);
    // Pool was already synced on account creation, so no redundant Aliyun call needed
    assert.equal(aliyunTrafficCalls, 1);

    // 3. Live WS frame: node-a uploads +100 MB, node-b uploads +50 MB
    //    Both nodes must immediately display shared pool total = 10 GB + 150 MB!
    const wsClientsHook = mock.hooks.find((h) => h.kind === "wsSend" && h.matcher === "/api/clients");
    const wsOut1 = wsClientsHook.fn(
      { connId: "ws-live" },
      {
        type: 1,
        data: JSON.stringify({
          status: "success",
          data: {
            online: ["node-a", "node-b"],
            data: {
              "node-a": { network: { totalUp: 600 * MB, totalDown: 10 }, uptime: 3610 },
              "node-b": { network: { totalUp: 250 * MB, totalDown: 20 }, uptime: 7210 },
            },
          },
        }),
      }
    );
    const frame1 = JSON.parse(wsOut1.data);
    assert.equal(frame1.data.data["node-a"].network.totalUp, 10 * GB + 150 * MB);
    assert.equal(frame1.data.data["node-b"].network.totalUp, 10 * GB + 150 * MB);

    // 4. Reboot node-a (uptime drops to 30s, counter resets to 25 MB) + background 1m sample
    latestStatus["node-a"] = { client: "node-a", net_total_up: 25 * MB, uptime: 30 };
    latestStatus["node-b"] = { client: "node-b", net_total_up: 260 * MB, uptime: 7270 };
    await app.monitor.sampleAgentTraffic();
    const pubAfterReboot = await mock.invokeRoute("GET", ROUTE_PREFIX + "/public/bindings", {
      context: {},
    });
    // Expected: 10 GB + 150 MB + 25 MB (post-reboot node-a) + 10 MB (node-b) = 10 GB + 185 MB
    assert.equal(pubAfterReboot.json.bindings["node-a"].usedBytes, 10 * GB + 185 * MB);
    assert.equal(pubAfterReboot.json.bindings["node-b"].usedBytes, 10 * GB + 185 * MB);

    // 5. Next day at 00:00 CST -> should NOT trigger daily sync yet
    fakeNow = new Date("2026-12-12T00:00:20+08:00");
    aliyunIntlBytes = 12 * GB;
    const cronFn = mock.crons[0].fn;
    cronFn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(aliyunTrafficCalls, 1);

    // 6. Next day at 00:01 CST -> triggers daily Aliyun sync, re-aligning pool to 12 GB & resetting delta
    fakeNow = new Date("2026-12-12T00:01:05+08:00");
    cronFn();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(aliyunTrafficCalls, 2);

    const pubAfterDaily = await mock.invokeRoute("GET", ROUTE_PREFIX + "/public/bindings", {
      context: {},
    });
    assert.equal(pubAfterDaily.json.bindings["node-a"].usedBytes, 12 * GB);
    assert.equal(pubAfterDaily.json.bindings["node-b"].usedBytes, 12 * GB);

    // 7. Another tick at 00:02 CST same day -> does NOT call Aliyun again
    fakeNow = new Date("2026-12-12T00:02:05+08:00");
    cronFn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(aliyunTrafficCalls, 2);

    app.unload();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

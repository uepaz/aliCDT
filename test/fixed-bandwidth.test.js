"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PluginStore } = require("../plugin/lib/store");
const {
  MonitorService,
  buildOverview,
  buildPublicBindings,
  observeAgentStatusMap,
} = require("../plugin/lib/monitor");
const { parseInstanceObject } = require("../plugin/lib/aliyun");
const { instanceUsesCdt } = require("../plugin/lib/compat");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ali-cdt-fixedbw-"));
}

test("instanceUsesCdt follows cdtMode override then InternetChargeType", () => {
  assert.equal(instanceUsesCdt({ internetChargeType: "PayByTraffic" }), true);
  assert.equal(instanceUsesCdt({ internetChargeType: "PayByBandwidth" }), false);
  assert.equal(instanceUsesCdt({ internetChargeType: "" }), true);
  assert.equal(instanceUsesCdt({ cdtMode: "cdt", internetChargeType: "PayByBandwidth" }), true);
  assert.equal(instanceUsesCdt({ cdtMode: "none", internetChargeType: "PayByTraffic" }), false);
});

test("parseInstanceObject prefers EIP billing method over instance public IP billing", () => {
  const a = parseInstanceObject({ InstanceId: "i-1", InternetChargeType: "PayByBandwidth" }, "cn-hongkong");
  assert.equal(a.internetChargeType, "PayByBandwidth");
  const b = parseInstanceObject(
    {
      InstanceId: "i-2",
      InternetChargeType: "PayByBandwidth",
      EipAddress: { IpAddress: "8.8.8.8", InternetChargeType: "PayByTraffic" },
    },
    "cn-hongkong"
  );
  assert.equal(b.internetChargeType, "PayByTraffic");
  assert.equal(b.publicIp, "8.8.8.8");
});

test("fixed-bandwidth instances are excluded from pools, agent deltas, bindings and breaker", async () => {
  const dir = makeTempDir();
  try {
    const store = new PluginStore(dir);
    const acc = store.saveAccount({ name: "Main", accessKeyId: "AK", accessKeySecret: "SK" });
    const cdt = store.saveInstance({
      accountId: acc.id,
      regionId: "cn-hongkong",
      instanceId: "i-cdt",
      name: "CDT",
      maxTrafficGb: 200,
      komariClientUuid: "u-cdt",
      internetChargeType: "PayByTraffic",
    });
    const fixed = store.saveInstance({
      accountId: acc.id,
      regionId: "ap-southeast-1",
      instanceId: "i-fixed",
      name: "FIXED",
      maxTrafficGb: 200,
      komariClientUuid: "u-fixed",
      internetChargeType: "PayByBandwidth",
    });

    // Agent deltas: only the CDT node is tracked / folded into the pool
    const ts = "2026-06-15T12:00:00Z";
    observeAgentStatusMap(store, { "u-cdt": { net_total_up: 100, uptime: 10 }, "u-fixed": { net_total_up: 100, uptime: 10 } }, ts);
    const res = observeAgentStatusMap(
      store,
      { "u-cdt": { net_total_up: 1100, uptime: 70 }, "u-fixed": { net_total_up: 999999, uptime: 70 } },
      ts
    );
    assert.equal(store.getClientTracker("u-fixed"), null);
    const pool = store.getPoolState(acc.id + ":international");
    assert.equal(pool.agentDeltaBytes, 1000);
    assert.deepEqual(res.changedPools, [acc.id + ":international"]);

    // Overview: pool has only the CDT instance; fixed instance flagged
    const ov = buildOverview(store, [], {});
    assert.equal(ov.pools.length, 1);
    assert.equal(ov.pools[0].instanceCount, 1);
    const fixedView = ov.instances.find((i) => i.id === fixed.id);
    assert.equal(fixedView.usesCdt, false);
    assert.equal(fixedView.usedGb, 0);
    assert.equal(fixedView.sharedPool, false);
    assert.equal(fixedView.isOverThreshold, false);

    // Public bindings: fixed node keeps Komari native traffic display
    const pub = buildPublicBindings(store, { enable_frontend_inject: true });
    assert.ok(pub.bindings["u-cdt"]);
    assert.equal(pub.bindings["u-fixed"], undefined);
    assert.equal(pub.bindings["u-cdt"].sharedPool, false);

    // Breaker: pool over threshold stops only the CDT instance
    const stops = [];
    const monitor = new MonitorService({
      store,
      server: {
        call: async (method) => {
          if (method === "admin:sendNotification") return null;
          if (method === "admin:listClients") return [];
          if (method === "common:getNodesLatestStatus") return {};
          throw new Error("Unexpected RPC " + method);
        },
      },
      aliyun: {
        getAccountTraffic: async () => ({
          chinaGb: 0,
          internationalGb: 199,
          internationalBytes: 199 * 1024 ** 3,
          chinaBytes: 0,
          billingMonth: "2026-06",
          queriedAt: ts,
        }),
        describeInstancesInRegion: async (_a, _s, regionId, ids) =>
          ids.map((id) => ({
            instanceId: id,
            regionId,
            status: "Running",
            internetChargeType: id === "i-fixed" ? "PayByBandwidth" : "PayByTraffic",
          })),
        lookupInstanceIpv6: async () => "",
        stopInstance: async (_a, _s, _r, instanceId) => {
          stops.push(instanceId);
        },
      },
      getConfig: async () => ({ threshold_action: "stop_notify", default_alert_percent: 90 }),
    });
    await monitor.refreshAll({ force: true });
    assert.deepEqual(stops, ["i-cdt"]);
    assert.equal(store.getClientTracker("u-fixed"), null);

    // Manual override to CDT brings it back into the pool
    store.saveInstance({ id: fixed.id, accountId: acc.id, regionId: "ap-southeast-1", instanceId: "i-fixed", cdtMode: "cdt" });
    const ov2 = buildOverview(store, [], {});
    assert.equal(ov2.pools[0].instanceCount, 2);
    assert.equal(store.getInstance(cdt.id).cdtMode, "auto");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

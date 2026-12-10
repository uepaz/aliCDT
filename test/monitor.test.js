"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { SecretBox, ENCRYPTED_PREFIX } = require("../plugin/lib/crypto");
const { PluginStore } = require("../plugin/lib/store");
const { matchInstanceToClients } = require("../plugin/lib/matcher");
const { MonitorService, buildOverview, buildPublicBindings } = require("../plugin/lib/monitor");
const { normalizeIP } = require("../plugin/lib/compat");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ali-cdt-test-"));
}

test("SecretBox encrypts with AES-256-GCM and persists master key across instances", () => {
  const dir = makeTempDir();
  try {
    const box1 = new SecretBox(dir);
    const enc = box1.encrypt("super-secret-ak-value");
    assert.ok(enc.startsWith(ENCRYPTED_PREFIX));
    assert.notEqual(enc, "super-secret-ak-value");

    const box2 = new SecretBox(dir);
    assert.equal(box2.decrypt(enc), "super-secret-ak-value");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeIP and matchInstanceToClients match IPv4 and compressed/expanded IPv6", () => {
  assert.equal(normalizeIP("2408:4000::1"), normalizeIP("2408:4000:0000:0000:0000:0000:0000:0001"));
  const clients = [
    { uuid: "u-v4", name: "HK Node", ipv4: "47.10.20.30", ipv6: "" },
    { uuid: "u-v6", name: "SG Node", ipv4: "", ipv6: "2408:4000:0:0:0:0:0:1" },
  ];

  const m1 = matchInstanceToClients({ publicIp: "47.10.20.30", publicIpv6: "" }, clients);
  assert.equal(m1.matchedClient.uuid, "u-v4");
  assert.equal(m1.matchType, "ipv4");

  const m2 = matchInstanceToClients({ publicIp: "", publicIpv6: "2408:4000::1" }, clients);
  assert.equal(m2.matchedClient.uuid, "u-v6");
  assert.equal(m2.matchType, "ipv6");
});

test("buildOverview deduplicates shared CDT pool and MonitorService sends one Komari alert per month", async () => {
  const dir = makeTempDir();
  try {
    const store = new PluginStore(dir);
    const acc = store.saveAccount({
      name: "Main Aliyun",
      accessKeyId: "LTAI5t1234567890",
      accessKeySecret: "secret-abc",
      siteType: "china",
    });

    // Two overseas instances sharing the same account's international CDT pool
    const ecs1 = store.saveInstance({
      accountId: acc.id,
      regionId: "cn-hongkong",
      instanceId: "i-hk-1",
      name: "HK-1",
      maxTrafficGb: 200,
      komariClientUuid: "komari-hk-1",
    });
    store.saveInstance({
      accountId: acc.id,
      regionId: "ap-southeast-1",
      instanceId: "i-sg-1",
      name: "SG-1",
      maxTrafficGb: 200,
    });
    // One domestic instance in the china pool
    store.saveInstance({
      accountId: acc.id,
      regionId: "cn-shanghai",
      instanceId: "i-sh-1",
      name: "SH-1",
      maxTrafficGb: 50,
    });

    const notifications = [];
    const mockServer = {
      call: async (method, params) => {
        if (method === "admin:listClients") {
          return [{ uuid: "komari-hk-1", name: "Komari HK", ipv4: "47.1.1.1", ipv6: "" }];
        }
        if (method === "admin:sendNotification") {
          notifications.push(params);
          return null;
        }
        throw new Error("Unexpected RPC " + method);
      },
    };

    const mockAliyun = {
      getAccountTraffic: async () => ({
        chinaGb: 10,
        internationalGb: 185, // 92.5% of 200GB -> triggers 90% alert
        billingMonth: "2026-06",
        queriedAt: "2026-06-15T12:00:00Z",
      }),
      describeInstancesInRegion: async (_ak, _sk, regionId, ids) =>
        ids.map((id) => ({
          instanceId: id,
          name: id,
          regionId,
          status: "Running",
          publicIp: id === "i-hk-1" ? "47.1.1.1" : "47.2.2.2",
          publicIpv6: "",
        })),
      lookupInstanceIpv6: async () => "",
    };

    const monitor = new MonitorService({
      store,
      aliyun: mockAliyun,
      server: mockServer,
      getConfig: async () => ({
        enable_alert_notification: true,
        default_alert_percent: 90,
        history_retention_days: 35,
      }),
    });

    // First refresh triggers 1 consolidated alert for the shared international pool
    const res1 = await monitor.refreshAll({ force: true });
    assert.equal(res1.errors.length, 0);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].event.event, "Traffic");
    assert.equal(notifications[0].event.clients.length, 1);
    assert.equal(notifications[0].event.clients[0].uuid, "komari-hk-1");

    // Second refresh in same billing month must NOT duplicate the alert
    await monitor.refreshAll({ force: true });
    assert.equal(notifications.length, 1);

    // Overview totals must deduplicate the shared international pool (185 GB counted once, not 370 GB!)
    const overview = buildOverview(
      store,
      [{ uuid: "komari-hk-1", name: "Komari HK", ipv4: "47.1.1.1", ipv6: "" }],
      { default_alert_percent: 90 }
    );
    assert.equal(overview.summary.chinaUsedGb, 10);
    assert.equal(overview.summary.internationalUsedGb, 185);
    assert.equal(overview.summary.totalUsedGb, 195);
    assert.equal(overview.summary.poolCount, 2);

    const hkView = overview.instances.find((i) => i.id === ecs1.id);
    assert.equal(hkView.sharedPool, true);
    assert.equal(hkView.sharedCount, 2);
    assert.equal(hkView.isOverThreshold, true);

    // Public bindings must expose ONLY bound nodes and never leak AK/Secret/InstanceId
    const pub = buildPublicBindings(store, { enable_frontend_inject: true, default_alert_percent: 90 });
    assert.equal(pub.enabled, true);
    assert.ok(pub.bindings["komari-hk-1"]);
    assert.equal(pub.bindings["komari-hk-1"].usedGb, 185);
    assert.equal(pub.bindings["komari-hk-1"].sharedPool, true);
    assert.equal(pub.bindings["komari-hk-1"].instanceId, undefined);
    assert.equal(pub.bindings["komari-hk-1"].accessKeyId, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

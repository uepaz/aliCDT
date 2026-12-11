"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PluginStore } = require("../plugin/lib/store");
const { MonitorService, buildOverview } = require("../plugin/lib/monitor");
const {
  AliyunClient,
  parseMoney,
  parseAccountBalanceResponse,
  parseBillOverviewResponse,
} = require("../plugin/lib/aliyun");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ali-cdt-breaker-"));
}

function setup(cfg, trafficGb) {
  const dir = makeTempDir();
  const store = new PluginStore(dir);
  const acc = store.saveAccount({
    name: "Main",
    accessKeyId: "LTAI_TEST_KEY_0001",
    accessKeySecret: "secret-abc",
    siteType: "china",
  });
  const hk = store.saveInstance({
    accountId: acc.id,
    regionId: "cn-hongkong",
    instanceId: "i-hk-1",
    name: "HK-1",
    maxTrafficGb: 200,
  });
  const sg = store.saveInstance({
    accountId: acc.id,
    regionId: "ap-southeast-1",
    instanceId: "i-sg-1",
    name: "SG-1",
    maxTrafficGb: 200,
  });

  const notifications = [];
  const stops = [];
  const server = {
    call: async (method, params) => {
      if (method === "admin:listClients") return [];
      if (method === "common:getNodesLatestStatus") return {};
      if (method === "admin:sendNotification") {
        notifications.push(params);
        return null;
      }
      throw new Error("Unexpected RPC " + method);
    },
  };
  const aliyun = {
    getAccountTraffic: async () => ({
      chinaGb: 0,
      internationalGb: trafficGb,
      billingMonth: "2026-06",
      queriedAt: "2026-06-15T12:00:00Z",
    }),
    describeInstancesInRegion: async (_ak, _sk, regionId, ids) =>
      ids.map((id) => ({ instanceId: id, name: id, regionId, status: "Running", publicIp: "", publicIpv6: "" })),
    lookupInstanceIpv6: async () => "",
    stopInstance: async (ak, sk, regionId, instanceId, mode) => {
      stops.push({ ak, sk, regionId, instanceId, mode });
      return { RequestId: "x" };
    },
  };
  const monitor = new MonitorService({
    store,
    aliyun,
    server,
    getConfig: async () =>
      Object.assign(
        { enable_alert_notification: true, default_alert_percent: 90, history_retention_days: 35 },
        cfg
      ),
  });
  return { dir, store, acc, hk, sg, monitor, notifications, stops, aliyun };
}

test("store normalizes new breaker / billing settings and per-instance overrides", () => {
  const dir = makeTempDir();
  try {
    const store = new PluginStore(dir);
    const def = store.getSettings();
    assert.equal(def.threshold_action, "notify");
    assert.equal(def.stop_mode, "KeepCharging");
    assert.equal(def.enable_billing, false);

    const saved = store.saveSettings({ threshold_action: "stop_notify", stop_mode: "StopCharging", enable_billing: true });
    assert.equal(saved.threshold_action, "stop_notify");
    assert.equal(saved.stop_mode, "StopCharging");
    assert.equal(saved.enable_billing, true);
    // invalid values keep previous
    const again = store.saveSettings({ threshold_action: "bogus", stop_mode: "nope" });
    assert.equal(again.threshold_action, "stop_notify");
    assert.equal(again.stop_mode, "StopCharging");

    const acc = store.saveAccount({ accessKeyId: "AK", accessKeySecret: "SK" });
    const inst = store.saveInstance({
      accountId: acc.id,
      regionId: "cn-hongkong",
      instanceId: "i-1",
      thresholdAction: "stop_notify",
      stopMode: "bad",
    });
    assert.equal(inst.thresholdAction, "stop_notify");
    assert.equal(inst.stopMode, null);
    // saving without the keys keeps overrides (e.g. re-import)
    const kept = store.saveInstance({ id: inst.id, accountId: acc.id, regionId: "cn-hongkong", instanceId: "i-1" });
    assert.equal(kept.thresholdAction, "stop_notify");
    const cleared = store.saveInstance({
      id: inst.id,
      accountId: acc.id,
      regionId: "cn-hongkong",
      instanceId: "i-1",
      thresholdAction: "",
    });
    assert.equal(cleared.thresholdAction, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("breaker stops instances once per billing month with per-instance stop mode override", async () => {
  const ctx = setup({ threshold_action: "stop_notify", stop_mode: "KeepCharging" }, 190);
  try {
    ctx.store.saveInstance({ id: ctx.sg.id, accountId: ctx.acc.id, regionId: "ap-southeast-1", instanceId: "i-sg-1", stopMode: "StopCharging" });

    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 2);
    const byId = Object.fromEntries(ctx.stops.map((s) => [s.instanceId, s]));
    assert.equal(byId["i-hk-1"].mode, "KeepCharging");
    assert.equal(byId["i-sg-1"].mode, "StopCharging");
    assert.equal(byId["i-hk-1"].sk, "secret-abc");
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0].event.message, /已自动停机/);
    assert.equal(ctx.store.getInstance(ctx.hk.id).status, "Stopping");

    // Status flips back to Running on refresh (user restarted) -> no repeat stop, no repeat alert
    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 2);
    assert.equal(ctx.notifications.length, 1);

    const ov = buildOverview(ctx.store, [], { threshold_action: "stop_notify" });
    const hkView = ov.instances.find((i) => i.instanceId === "i-hk-1");
    assert.equal(hkView.effectiveAction, "stop_notify");
    assert.equal(hkView.breakerStop.ok, true);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test("notify-only mode never stops; per-instance stop override still applies", async () => {
  const ctx = setup({ threshold_action: "notify" }, 190);
  try {
    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 0);
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0].event.message, /流量告警/);

    // Override one instance to stop_notify -> stop it and send a breaker notice (alert already sent)
    ctx.store.saveInstance({ id: ctx.hk.id, accountId: ctx.acc.id, regionId: "cn-hongkong", instanceId: "i-hk-1", thresholdAction: "stop_notify" });
    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 1);
    assert.equal(ctx.stops[0].instanceId, "i-hk-1");
    assert.equal(ctx.notifications.length, 2);
    assert.match(ctx.notifications[1].event.message, /熔断/);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test("breaker skips already-stopped instances and still stops when notifications are disabled", async () => {
  const ctx = setup({ threshold_action: "stop_notify", enable_alert_notification: false }, 190);
  try {
    ctx.aliyun.describeInstancesInRegion = async (_ak, _sk, regionId, ids) =>
      ids.map((id) => ({ instanceId: id, name: id, regionId, status: id === "i-hk-1" ? "Stopped" : "Running" }));
    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 1);
    assert.equal(ctx.stops[0].instanceId, "i-sg-1");
    assert.equal(ctx.notifications.length, 0);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test("breaker below threshold does nothing; failed stop is recorded and not retried immediately", async () => {
  const ctx = setup({ threshold_action: "stop_notify" }, 100);
  try {
    await ctx.monitor.refreshAll({ force: true });
    assert.equal(ctx.stops.length, 0);
    assert.equal(ctx.notifications.length, 0);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }

  const ctx2 = setup({ threshold_action: "stop_notify" }, 199);
  try {
    let calls = 0;
    ctx2.aliyun.stopInstance = async () => {
      calls++;
      const err = new Error("Forbidden.RAM");
      err.code = "Forbidden.RAM";
      throw err;
    };
    await ctx2.monitor.refreshAll({ force: true });
    assert.equal(calls, 2);
    assert.equal(ctx2.notifications.length, 1);
    assert.match(ctx2.notifications[0].event.message, /停机失败/);
    await ctx2.monitor.refreshAll({ force: true });
    assert.equal(calls, 2);
    assert.equal(ctx2.notifications.length, 1);
  } finally {
    fs.rmSync(ctx2.dir, { recursive: true, force: true });
  }
});

test("BSS parsing and endpoint selection for china (CNY) and international (USD)", async () => {
  assert.equal(parseMoney("1,234.56"), 1234.56);
  assert.equal(parseMoney(""), null);
  const bal = parseAccountBalanceResponse({ Data: { AvailableAmount: "2,000.10", Currency: "CNY" } }, "CNY");
  assert.equal(bal.balance, 2000.1);
  assert.equal(bal.currency, "CNY");
  const bill = parseBillOverviewResponse(
    { Data: { BillingCycle: "2026-06", Items: { Item: [{ PretaxAmount: 1.234, Currency: "USD" }, { PretaxAmount: "2.5" }] } } },
    "USD"
  );
  assert.equal(bill.monthCost, 3.73);
  assert.equal(bill.currency, "USD");

  const requests = [];
  const client = new AliyunClient({
    fetch: async (url, init) => {
      const params = new URLSearchParams(init.body);
      requests.push({ url, action: params.get("Action"), version: params.get("Version"), cycle: params.get("BillingCycle") });
      const body =
        params.get("Action") === "QueryAccountBalance"
          ? { Code: "200", Success: true, Data: { AvailableAmount: "10.00", Currency: "USD" } }
          : { Code: "Success", Success: true, Data: { Items: { Item: [{ PretaxAmount: 4 }] } } };
      return { status: 200, text: async () => JSON.stringify(body) };
    },
  });
  const b = await client.queryAccountBalance("ak", "sk", "international");
  assert.equal(b.balance, 10);
  const o = await client.queryBillOverview("ak", "sk", "china", "2026-06");
  assert.equal(o.monthCost, 4);
  assert.equal(o.billingCycle, "2026-06");
  assert.equal(requests[0].url, "https://business.ap-southeast-1.aliyuncs.com/");
  assert.equal(requests[1].url, "https://business.aliyuncs.com/");
  assert.equal(requests[1].version, "2017-12-14");
  assert.equal(requests[1].cycle, "2026-06");
});

test("refreshBilling caches balance and month cost per account and keeps errors", async () => {
  const ctx = setup({}, 0);
  try {
    ctx.aliyun.queryAccountBalance = async () => ({ balance: 88.5, currency: "CNY" });
    ctx.aliyun.queryBillOverview = async (_a, _s, _site, cycle) => ({ monthCost: 12.3, currency: "CNY", billingCycle: cycle });
    const r = await ctx.monitor.refreshBilling();
    assert.equal(r.updated, 1);
    const b = ctx.store.getBilling(ctx.acc.id);
    assert.equal(b.balance, 88.5);
    assert.equal(b.monthCost, 12.3);
    assert.equal(b.currency, "CNY");
    assert.equal(b.error, "");

    ctx.aliyun.queryBillOverview = async () => {
      throw new Error("Forbidden");
    };
    await ctx.monitor.refreshBilling();
    const b2 = ctx.store.getBilling(ctx.acc.id);
    assert.equal(b2.monthCost, 12.3); // previous value kept
    assert.match(b2.error, /Forbidden/);
    const ov = buildOverview(ctx.store, [], {});
    assert.equal(ov.accounts[0].billing.balance, 88.5);
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

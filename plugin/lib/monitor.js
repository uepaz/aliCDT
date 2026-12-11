"use strict";

const { trafficClass } = require("./aliyun");
const { cdtBillingMonth, cstNowParts, computeCounterDelta, instanceUsesCdt, maskAccessKeyId, roundTo } = require("./compat");
const { fetchKomariClients, matchInstanceToClients } = require("./matcher");

const GB_BYTES = 1024 * 1024 * 1024;
const LIVE_HISTORY_INTERVAL_MS = 30 * 60 * 1000;
const STOP_MAX_ATTEMPTS = 3;
const STOP_RETRY_INTERVAL_MS = 10 * 60 * 1000;

const POOL_LABELS = {
  china: "中国内地",
  international: "中国香港及海外",
};

function poolKeyOf(accountId, regionId) {
  return accountId + ":" + trafficClass(regionId);
}

function getPoolTotalBytes(poolState) {
  if (!poolState || typeof poolState !== "object") return 0;
  if (typeof poolState.baseBytes === "number" && Number.isFinite(poolState.baseBytes)) {
    const base = Math.max(0, Math.round(poolState.baseBytes));
    const delta =
      typeof poolState.agentDeltaBytes === "number" && Number.isFinite(poolState.agentDeltaBytes)
        ? Math.max(0, Math.round(poolState.agentDeltaBytes))
        : 0;
    return base + delta;
  }
  if (typeof poolState.usedBytes === "number" && Number.isFinite(poolState.usedBytes)) {
    return Math.max(0, Math.round(poolState.usedBytes));
  }
  return Math.max(0, Math.round((Number(poolState.usedGb) || 0) * GB_BYTES));
}

function extractRawUpAndUptime(record) {
  if (!record || typeof record !== "object") return null;
  let totalUp = null;
  if (typeof record.net_total_up === "number" && Number.isFinite(record.net_total_up)) {
    totalUp = record.net_total_up;
  } else if (
    record.network &&
    typeof record.network === "object" &&
    typeof record.network.totalUp === "number" &&
    Number.isFinite(record.network.totalUp)
  ) {
    totalUp = record.network.totalUp;
  } else if (typeof record.totalUp === "number" && Number.isFinite(record.totalUp)) {
    totalUp = record.totalUp;
  }
  if (totalUp === null || totalUp < 0) return null;
  const rawUptime = Number(record.uptime || 0);
  const uptime = Number.isFinite(rawUptime) && rawUptime > 0 ? Math.floor(rawUptime) : 0;
  return { totalUp: Math.round(totalUp), uptime };
}

/**
 * Fetch latest in-memory node status from Komari via local system RPC
 * (zero external requests, does not touch Aliyun API or Komari DB).
 */
async function fetchKomariLatestStatus(server) {
  const resultMap = new Map();
  if (!server || typeof server.call !== "function") return resultMap;
  try {
    const raw = await server.call("common:getNodesLatestStatus", {});
    if (!raw || typeof raw !== "object") return resultMap;
    const keys = Object.keys(raw);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const item = raw[k];
      const extracted = extractRawUpAndUptime(item);
      if (extracted) {
        const uuid = (item && typeof item.client === "string" && item.client) || k;
        resultMap.set(uuid, extracted);
      }
    }
  } catch (_) {}
  return resultMap;
}

/**
 * Observe raw Agent upload counters for bound Komari nodes and fold positive
 * deltas into their shared Aliyun account CDT traffic pool.
 *
 * First observation for a newly bound/reset node only records the baseline
 * (`delta = 0`) so pre-existing Agent traffic is never double-counted.
 */
function observeAgentStatusMap(store, statusMap, nowIso) {
  const changedPools = new Set();
  let trackerChanged = false;
  if (!store || !statusMap) {
    return { changedPools: [], trackerChanged: false };
  }

  const ts = nowIso || new Date().toISOString();
  const enabledAccounts = new Set(
    store
      .listAccounts()
      .filter((a) => a && a.enabled !== false)
      .map((a) => a.id)
  );

  // Deduplicate by komariClientUuid so a single Komari node's delta is never counted twice
  const boundClients = new Map();
  const instances = store.listInstances();
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    if (!inst || inst.enabled === false || !inst.komariClientUuid) continue;
    if (!enabledAccounts.has(inst.accountId)) continue;
    // Fixed-bandwidth instances are not metered by CDT: never fold their traffic into a pool
    if (!instanceUsesCdt(inst)) continue;
    if (!boundClients.has(inst.komariClientUuid)) {
      boundClients.set(inst.komariClientUuid, poolKeyOf(inst.accountId, inst.regionId));
    }
  }

  const isMap = typeof statusMap.get === "function";

  for (const [uuid, pKey] of boundClients.entries()) {
    const rawEntry = isMap ? statusMap.get(uuid) : statusMap[uuid];
    const sample = extractRawUpAndUptime(rawEntry);
    if (!sample) continue;

    const tracker = store.getClientTracker(uuid);
    if (!tracker || tracker.poolKey !== pKey || typeof tracker.lastRawUp !== "number") {
      // Initial baseline capture: do not add pre-existing Agent traffic to CDT pool
      store.setClientTracker(uuid, {
        poolKey: pKey,
        lastRawUp: sample.totalUp,
        lastUptime: sample.uptime,
        updatedAt: ts,
      });
      trackerChanged = true;
      continue;
    }

    const delta = computeCounterDelta(
      sample.totalUp,
      tracker.lastRawUp,
      sample.uptime,
      tracker.lastUptime
    );

    if (sample.totalUp !== tracker.lastRawUp || sample.uptime !== tracker.lastUptime) {
      store.setClientTracker(uuid, {
        poolKey: pKey,
        lastRawUp: sample.totalUp,
        lastUptime: sample.uptime,
        updatedAt: ts,
      });
      trackerChanged = true;
    }

    if (delta > 0) {
      const pool = store.getPoolState(pKey) || {};
      const baseBytes =
        typeof pool.baseBytes === "number" && Number.isFinite(pool.baseBytes)
          ? Math.max(0, Math.round(pool.baseBytes))
          : getPoolTotalBytes(pool);
      const prevDelta =
        typeof pool.agentDeltaBytes === "number" && Number.isFinite(pool.agentDeltaBytes)
          ? Math.max(0, Math.round(pool.agentDeltaBytes))
          : 0;
      const nextDelta = prevDelta + delta;
      const nextTotal = baseBytes + nextDelta;
      store.setPoolState(pKey, {
        baseBytes,
        agentDeltaBytes: nextDelta,
        usedBytes: nextTotal,
        usedGb: roundTo(nextTotal / GB_BYTES, 4),
        billingMonth: pool.billingMonth || cdtBillingMonth(ts),
        updatedAt: ts,
      });
      changedPools.add(pKey);
    }
  }

  return {
    changedPools: Array.from(changedPools),
    trackerChanged,
  };
}

/**
 * Build deduplicated CDT traffic overview across all configured accounts & ECS instances.
 * When multiple ECS instances under the same Aliyun account share a CDT pool
 * (same trafficClass: "china" or "international"), that pool's traffic is counted
 * only once in summary totals and each instance is marked `sharedPool: true`.
 */
function buildOverview(store, komariClients, pluginConfig) {
  const cfgAction = pluginConfig && pluginConfig.threshold_action === "stop_notify" ? "stop_notify" : "notify";
  const cfgStopMode = pluginConfig && pluginConfig.stop_mode === "StopCharging" ? "StopCharging" : "KeepCharging";
  const accounts = store.listAccounts();
  const instances = store.listInstances();
  const clientMap = new Map();
  if (Array.isArray(komariClients)) {
    for (let i = 0; i < komariClients.length; i++) {
      clientMap.set(komariClients[i].uuid, komariClients[i]);
    }
  }
  const accountMap = new Map();
  for (let i = 0; i < accounts.length; i++) {
    accountMap.set(accounts[i].id, accounts[i]);
  }

  const defaultAlertPercent = clampPercent(
    pluginConfig && pluginConfig.default_alert_percent !== undefined
      ? pluginConfig.default_alert_percent
      : 90
  );

  // Group enabled instances by CDT pool (accountId + china/international)
  const poolInstanceIds = new Map();
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    if (!instanceUsesCdt(inst)) continue;
    const key = poolKeyOf(inst.accountId, inst.regionId);
    if (!poolInstanceIds.has(key)) poolInstanceIds.set(key, []);
    poolInstanceIds.get(key).push(inst.id);
  }

  // Deduplicated pool stats
  const poolsView = [];
  let totalChinaGb = 0;
  let totalInternationalGb = 0;
  let totalLimitGb = 0;
  const countedPoolLimit = new Set();

  for (const [key, instIds] of poolInstanceIds.entries()) {
    const sep = key.indexOf(":");
    const accountId = key.slice(0, sep);
    const cls = key.slice(sep + 1);
    const acc = accountMap.get(accountId);
    const poolState = store.getPoolState(key) || {};
    const usedBytes = getPoolTotalBytes(poolState);
    const usedGb = roundTo(usedBytes / GB_BYTES, 2);

    if (cls === "china") totalChinaGb += usedGb;
    else totalInternationalGb += usedGb;

    // Pool limit = max configured limit among instances sharing the pool (avoid double counting shared pool)
    let poolLimitGb = 0;
    for (let i = 0; i < instIds.length; i++) {
      const found = instances.find((x) => x.id === instIds[i]);
      if (found && Number(found.maxTrafficGb) > poolLimitGb) {
        poolLimitGb = Number(found.maxTrafficGb);
      }
    }
    if (!countedPoolLimit.has(key)) {
      countedPoolLimit.add(key);
      totalLimitGb += poolLimitGb;
    }

    poolsView.push({
      poolKey: key,
      accountId,
      accountName: acc ? acc.name : accountId,
      trafficClass: cls,
      poolLabel: POOL_LABELS[cls] || cls,
      usedGb,
      limitGb: roundTo(poolLimitGb, 2),
      percent: poolLimitGb > 0 ? roundTo((usedGb / poolLimitGb) * 100, 1) : 0,
      instanceCount: instIds.length,
      sharedPool: instIds.length > 1,
      billingMonth: poolState.billingMonth || cdtBillingMonth(new Date()),
      updatedAt: poolState.updatedAt || null,
      error: poolState.error || "",
    });
  }

  // Per-instance view
  const instancesView = instances.map((inst) => {
    const acc = accountMap.get(inst.accountId);
    const cls = trafficClass(inst.regionId);
    const pKey = poolKeyOf(inst.accountId, inst.regionId);
    const poolState = store.getPoolState(pKey) || {};
    const peerIds = poolInstanceIds.get(pKey) || [inst.id];
    const usesCdt = instanceUsesCdt(inst);
    const usedBytes = usesCdt ? getPoolTotalBytes(poolState) : 0;
    const usedGb = roundTo(usedBytes / GB_BYTES, 2);
    const limitGb = roundTo(inst.maxTrafficGb || 0, 2);
    const percent = limitGb > 0 ? roundTo((usedGb / limitGb) * 100, 1) : 0;
    const alertPercent = inst.alertPercent !== null && inst.alertPercent !== undefined
      ? clampPercent(inst.alertPercent)
      : defaultAlertPercent;

    const boundClient = inst.komariClientUuid ? clientMap.get(inst.komariClientUuid) || null : null;
    const suggestion = !boundClient ? matchInstanceToClients(inst, komariClients) : { matchedClient: null, matchType: null };

    return {
      id: inst.id,
      accountId: inst.accountId,
      accountName: acc ? acc.name : inst.accountId,
      regionId: inst.regionId,
      instanceId: inst.instanceId,
      name: inst.name,
      remark: inst.remark || "",
      enabled: inst.enabled !== false,
      status: inst.status || "Unknown",
      publicIp: inst.publicIp || "",
      publicIpv6: inst.publicIpv6 || "",
      poolKey: pKey,
      trafficClass: cls,
      poolLabel: POOL_LABELS[cls] || cls,
      sharedPool: usesCdt && peerIds.length > 1,
      sharedCount: peerIds.length,
      usesCdt,
      cdtMode: inst.cdtMode || "auto",
      internetChargeType: inst.internetChargeType || "",
      usedGb,
      limitGb,
      percent,
      alertPercent,
      alertPercentOverride:
        inst.alertPercent !== null && inst.alertPercent !== undefined ? clampPercent(inst.alertPercent) : null,
      isOverThreshold: usesCdt && limitGb > 0 && percent >= alertPercent,
      thresholdAction: inst.thresholdAction || null,
      stopMode: inst.stopMode || null,
      effectiveAction: resolveThresholdAction(inst, cfgAction),
      effectiveStopMode: resolveStopMode(inst, cfgStopMode),
      breakerStop: (function () {
        const rec = store.getStopRecord(inst.id + ":" + (poolState.billingMonth || cdtBillingMonth(new Date())));
        if (!rec) return null;
        return {
          ok: Boolean(rec.ok),
          skipped: rec.skipped || "",
          error: rec.error || "",
          stopMode: rec.stopMode || "",
          at: rec.stoppedAt || rec.lastAttemptAt || null,
        };
      })(),
      billingMonth: poolState.billingMonth || cdtBillingMonth(new Date()),
      trafficUpdatedAt: poolState.updatedAt || null,
      trafficError: poolState.error || "",
      lastCheckedAt: inst.lastCheckedAt || null,
      lastError: inst.lastError || "",
      komariClientUuid: inst.komariClientUuid || "",
      komariClientName: boundClient ? boundClient.name : "",
      suggestedClientUuid: suggestion.matchedClient ? suggestion.matchedClient.uuid : "",
      suggestedClientName: suggestion.matchedClient ? suggestion.matchedClient.name : "",
      suggestedMatchType: suggestion.matchType || "",
    };
  });

  const accountsView = accounts.map((acc) => {
    const accInstances = instances.filter((i) => i.accountId === acc.id);
    const cnPool = store.getPoolState(acc.id + ":china");
    const intlPool = store.getPoolState(acc.id + ":international");
    return {
      id: acc.id,
      name: acc.name,
      accessKeyId: acc.accessKeyId,
      accessKeyIdMasked: maskAccessKeyId(acc.accessKeyId),
      secretConfigured: Boolean(acc.accessKeySecretEnc),
      siteType: acc.siteType || "china",
      remark: acc.remark || "",
      enabled: acc.enabled !== false,
      instanceCount: accInstances.length,
      chinaUsedGb: cnPool ? roundTo(getPoolTotalBytes(cnPool) / GB_BYTES, 2) : 0,
      internationalUsedGb: intlPool ? roundTo(getPoolTotalBytes(intlPool) / GB_BYTES, 2) : 0,
      billing: store.getBilling(acc.id),
      updatedAt: acc.updatedAt || null,
    };
  });

  const runningCount = instancesView.filter((i) => i.status === "Running").length;
  const boundCount = instancesView.filter((i) => Boolean(i.komariClientUuid)).length;

  return {
    summary: {
      accountCount: accounts.length,
      instanceCount: instances.length,
      runningCount,
      boundCount,
      poolCount: poolsView.length,
      chinaUsedGb: roundTo(totalChinaGb, 2),
      internationalUsedGb: roundTo(totalInternationalGb, 2),
      totalUsedGb: roundTo(totalChinaGb + totalInternationalGb, 2),
      totalLimitGb: roundTo(totalLimitGb, 2),
      lastPollAt: store.data.lastPollAt,
      lastPollError: store.data.lastPollError || "",
      lastBillingAt: store.data.lastBillingAt || null,
      billingEnabled: Boolean(pluginConfig && pluginConfig.enable_billing),
    },
    accounts: accountsView,
    pools: poolsView,
    instances: instancesView,
    komariClients: (komariClients || []).map((c) => ({
      uuid: c.uuid,
      name: c.name,
      ipv4: c.ipv4,
      ipv6: c.ipv6,
      region: c.region,
      group: c.group,
    })),
    logs: store.data.logs.slice(0, 50),
  };
}

/**
 * Build safe, non-sensitive public bindings payload for frontend inject.js
 * and backend traffic-quota override hooks.
 * Exposes ONLY CDT usage stats mapped by komariClientUuid (no AK, no InstanceId, no IPs).
 */
function buildPublicBindings(store, pluginConfig, clientNameMap) {
  const injectEnabled =
    !pluginConfig || pluginConfig.enable_frontend_inject !== false;
  if (!injectEnabled) {
    return { enabled: false, bindings: {} };
  }

  const instances = store.listInstances();
  const poolCounts = new Map();
  for (let i = 0; i < instances.length; i++) {
    if (!instanceUsesCdt(instances[i])) continue;
    const key = poolKeyOf(instances[i].accountId, instances[i].regionId);
    poolCounts.set(key, (poolCounts.get(key) || 0) + 1);
  }

  const defaultAlertPercent = clampPercent(
    pluginConfig && pluginConfig.default_alert_percent !== undefined
      ? pluginConfig.default_alert_percent
      : 90
  );

  const bindings = {};
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i];
    if (inst.enabled === false || !inst.komariClientUuid) continue;
    // Fixed-bandwidth nodes keep Komari's native traffic display
    if (!instanceUsesCdt(inst)) continue;
    const cls = trafficClass(inst.regionId);
    const pKey = poolKeyOf(inst.accountId, inst.regionId);
    const poolState = store.getPoolState(pKey) || {};
    const usedBytes = getPoolTotalBytes(poolState);
    const usedGb = roundTo(usedBytes / GB_BYTES, 2);
    const limitGb = roundTo(inst.maxTrafficGb || 0, 2);
    const limitBytes = Math.max(0, Math.round((Number(inst.maxTrafficGb) || 0) * GB_BYTES));
    const hasTrafficData = Boolean(
      poolState.syncedAt ||
        poolState.updatedAt ||
        usedBytes > 0 ||
        (typeof poolState.usedGb === "number" && poolState.usedGb > 0)
    );
    const percent = limitGb > 0 ? roundTo((usedGb / limitGb) * 100, 1) : 0;
    const sharedCount = poolCounts.get(pKey) || 1;
    const alertPercent = inst.alertPercent !== null && inst.alertPercent !== undefined
      ? clampPercent(inst.alertPercent)
      : defaultAlertPercent;

    const mappedName =
      clientNameMap && typeof clientNameMap.get === "function"
        ? clientNameMap.get(inst.komariClientUuid) || ""
        : "";

    bindings[inst.komariClientUuid] = {
      clientUuid: inst.komariClientUuid,
      clientName: mappedName,
      trafficClass: cls,
      poolLabel: POOL_LABELS[cls] || cls,
      usedGb,
      usedBytes,
      limitGb,
      limitBytes,
      hasTrafficData,
      percent,
      alertPercent,
      isOverThreshold: limitGb > 0 && percent >= alertPercent,
      sharedPool: sharedCount > 1,
      sharedCount,
      status: inst.status || "Unknown",
      billingMonth: poolState.billingMonth || cdtBillingMonth(new Date()),
      updatedAt: poolState.updatedAt || inst.lastCheckedAt || null,
    };
  }

  return {
    enabled: true,
    bindings,
  };
}

/**
 * Fast synchronous override map for HTTP/WS traffic-quota replacement hooks.
 * Returns null if replacement is disabled or no bound nodes exist.
 */
function buildTrafficOverrides(store, pluginConfig) {
  const pub = buildPublicBindings(store, pluginConfig);
  if (!pub.enabled) return null;
  const keys = Object.keys(pub.bindings);
  if (keys.length === 0) return null;
  return pub.bindings;
}

function clampPercent(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 90;
  return Math.min(100, Math.max(1, n));
}

class MonitorService {
  constructor(opts) {
    this.store = opts.store;
    this.aliyun = opts.aliyun;
    this.server = opts.server;
    this.getConfig = opts.getConfig || (async () => ({}));
    this._polling = false;
    this._sampling = false;
    this._liveDirty = false;
    this._billing = false;
    this._stoppingKeys = new Set();
  }

  isPolling() {
    return this._polling;
  }

  /**
   * Synchronously fold live Agent upload deltas from WS / HTTP status hooks
   * into memory (persisted on the next 1-minute tick or unload).
   */
  observeLiveStatus(statusMap) {
    if (this._polling || !statusMap) return;
    const res = observeAgentStatusMap(this.store, statusMap, new Date().toISOString());
    if (res.changedPools.length > 0 || res.trackerChanged) {
      this._liveDirty = true;
    }
  }

  /**
   * Capture initial Agent upload baselines for newly bound Komari nodes so
   * pre-existing traffic before binding is not added to the Aliyun CDT pool.
   */
  async initClientTrackers() {
    const latestStatusMap = await fetchKomariLatestStatus(this.server);
    if (latestStatusMap.size === 0) return;
    const res = observeAgentStatusMap(this.store, latestStatusMap, new Date().toISOString());
    if (res.changedPools.length > 0 || res.trackerChanged) {
      this.store.save();
      this._liveDirty = false;
    }
  }

  /**
   * Minute-level local Agent traffic delta accumulation (reads Komari's
   * in-memory latest reports only — zero Aliyun API requests).
   */
  async sampleAgentTraffic() {
    if (this._polling || this._sampling) {
      return { skipped: true };
    }
    this._sampling = true;
    try {
      const nowIso = new Date().toISOString();
      const latestStatusMap = await fetchKomariLatestStatus(this.server);
      const res = observeAgentStatusMap(this.store, latestStatusMap, nowIso);

      const shouldSave = res.changedPools.length > 0 || res.trackerChanged || this._liveDirty;
      let historyDirty = false;

      if (res.changedPools.length > 0) {
        const cfg = (await this.getConfig()) || {};
        const retentionDays = Math.max(1, Number(cfg.history_retention_days || 35));

        const touchedAccountIds = new Set();
        for (let i = 0; i < res.changedPools.length; i++) {
          const pKey = res.changedPools[i];
          const sep = pKey.indexOf(":");
          if (sep > 0) touchedAccountIds.add(pKey.slice(0, sep));
          const poolState = this.store.getPoolState(pKey);
          if (!poolState) continue;
          const usedGb = roundTo(getPoolTotalBytes(poolState) / GB_BYTES, 4);
          const appended = this.store.appendPoolHistory(
            pKey,
            {
              ts: nowIso,
              usedGb,
              billingMonth: poolState.billingMonth || cdtBillingMonth(nowIso),
            },
            retentionDays,
            LIVE_HISTORY_INTERVAL_MS
          );
          if (appended) historyDirty = true;
        }

        if (touchedAccountIds.size > 0) {
          let komariClients = [];
          try {
            komariClients = await fetchKomariClients(this.server);
          } catch (_) {
            komariClients = [];
          }
          const clientByUuid = new Map(komariClients.map((c) => [c.uuid, c]));
          const allInstances = this.store.listInstances().filter((i) => i.enabled !== false);
          for (const accountId of touchedAccountIds) {
            const acc = this.store.getAccount(accountId);
            if (!acc || acc.enabled === false) continue;
            const accInstances = allInstances.filter((i) => i.accountId === acc.id);
            if (accInstances.length === 0) continue;
            await this._checkAndNotify(acc, accInstances, clientByUuid, cfg);
          }
        }
      }

      if (shouldSave) {
        this.store.save();
        this._liveDirty = false;
      }
      if (historyDirty) {
        this.store.saveHistory();
      }
      return { skipped: false, changedPools: res.changedPools };
    } finally {
      this._sampling = false;
    }
  }

  async refreshAll(options) {
    if (this._polling) {
      return { skipped: true, reason: "already_running" };
    }
    this._polling = true;
    const force = Boolean(options && options.force);
    const targetAccountId = options && options.accountId ? String(options.accountId) : "";
    const targetInstanceId = options && options.instanceId ? String(options.instanceId) : "";
    const dailyDate = options && options.dailyDate ? String(options.dailyDate) : "";

    try {
      const cfg = (await this.getConfig()) || {};
      const retentionDays = Math.max(1, Number(cfg.history_retention_days || 35));

      let accounts = this.store.listAccounts().filter((a) => a.enabled !== false);
      if (targetAccountId) {
        accounts = accounts.filter((a) => a.id === targetAccountId);
      }
      let allInstances = this.store.listInstances().filter((i) => i.enabled !== false);
      if (targetInstanceId) {
        allInstances = allInstances.filter((i) => i.id === targetInstanceId);
        const instAccountIds = new Set(allInstances.map((i) => i.accountId));
        accounts = accounts.filter((a) => instAccountIds.has(a.id));
      }

      let komariClients = [];
      let latestStatusMap = new Map();
      try {
        [komariClients, latestStatusMap] = await Promise.all([
          fetchKomariClients(this.server).catch(() => []),
          fetchKomariLatestStatus(this.server),
        ]);
      } catch (_) {
        komariClients = [];
        latestStatusMap = new Map();
      }
      const clientByUuid = new Map(komariClients.map((c) => [c.uuid, c]));

      let historyDirty = false;
      let polledAccounts = 0;
      let polledInstances = 0;
      const errors = [];

      for (let aIdx = 0; aIdx < accounts.length; aIdx++) {
        const acc = accounts[aIdx];
        const accInstances = allInstances.filter((i) => i.accountId === acc.id);

        let secret = "";
        try {
          secret = this.store.getAccountSecret(acc);
        } catch (secErr) {
          const msg = "解密账号 " + acc.name + " Secret 失败: " + secErr.message;
          errors.push(msg);
          this.store.addLog("error", msg);
          continue;
        }
        if (!secret) {
          const msg = "账号 " + acc.name + " 未配置 AccessKey Secret";
          errors.push(msg);
          this.store.addLog("warn", msg);
          continue;
        }

        // 1. Query account-level real CDT traffic (both China & International pools in one call)
        polledAccounts++;
        try {
          const traffic = await this.aliyun.getAccountTraffic(acc.accessKeyId, secret, { force });
          const classesToSync = ["china", "international"];

          for (let cIdx = 0; cIdx < classesToSync.length; cIdx++) {
            const cls = classesToSync[cIdx];
            const pKey = acc.id + ":" + cls;
            const usedGb = cls === "china" ? traffic.chinaGb : traffic.internationalGb;
            const rawBytes = cls === "china" ? traffic.chinaBytes : traffic.internationalBytes;
            const usedBytes =
              typeof rawBytes === "number" && Number.isFinite(rawBytes)
                ? Math.max(0, Math.round(rawBytes))
                : Math.max(0, Math.round((Number(usedGb) || 0) * GB_BYTES));
            this.store.setPoolState(pKey, {
              baseBytes: usedBytes,
              agentDeltaBytes: 0,
              usedBytes,
              usedGb: roundTo(usedBytes / GB_BYTES, 4),
              billingMonth: traffic.billingMonth,
              syncedAt: traffic.queriedAt,
              updatedAt: traffic.queriedAt,
              error: "",
            });
            const hasInstancesInPool = accInstances.some(
              (i) => instanceUsesCdt(i) && trafficClass(i.regionId) === cls
            );
            if (hasInstancesInPool || usedBytes > 0) {
              const appended = this.store.appendPoolHistory(
                pKey,
                { ts: traffic.queriedAt, usedGb, billingMonth: traffic.billingMonth },
                retentionDays
              );
              if (appended) historyDirty = true;
            }
          }

          // Re-anchor every bound Komari node under this account to its current Agent counter
          for (let i = 0; i < accInstances.length; i++) {
            const inst = accInstances[i];
            if (!inst.komariClientUuid || !instanceUsesCdt(inst)) continue;
            const pKey = poolKeyOf(acc.id, inst.regionId);
            const live = latestStatusMap.get(inst.komariClientUuid);
            if (live) {
              this.store.setClientTracker(inst.komariClientUuid, {
                poolKey: pKey,
                lastRawUp: live.totalUp,
                lastUptime: live.uptime,
                updatedAt: traffic.queriedAt,
              });
            } else {
              this.store.deleteClientTracker(inst.komariClientUuid);
            }
          }
        } catch (cdtErr) {
          const msg = "账号 " + acc.name + " CDT 流量查询失败: " + (cdtErr.message || String(cdtErr));
          errors.push(msg);
          this.store.addLog("error", msg);
          const classes = new Set(accInstances.map((i) => trafficClass(i.regionId)));
          for (const cls of classes) {
            this.store.setPoolState(acc.id + ":" + cls, {
              error: cdtErr.message || String(cdtErr),
              updatedAt: new Date().toISOString(),
            });
          }
        }

        // 2. Refresh ECS status & public IPv4/IPv6 batched by region
        const byRegion = new Map();
        for (let i = 0; i < accInstances.length; i++) {
          const inst = accInstances[i];
          if (!byRegion.has(inst.regionId)) byRegion.set(inst.regionId, []);
          byRegion.get(inst.regionId).push(inst);
        }

        for (const [regionId, regionInsts] of byRegion.entries()) {
          const ids = regionInsts.map((i) => i.instanceId);
          try {
            const remoteList = await this.aliyun.describeInstancesInRegion(
              acc.accessKeyId,
              secret,
              regionId,
              ids
            );
            const remoteById = new Map(remoteList.map((r) => [r.instanceId, r]));
            const checkedAt = new Date().toISOString();

            for (let i = 0; i < regionInsts.length; i++) {
              const inst = regionInsts[i];
              polledInstances++;
              const remote = remoteById.get(inst.instanceId);
              if (!remote) {
                inst.status = "Unknown";
                inst.lastError = "阿里云未返回该实例，请确认实例 ID 与地域";
                inst.lastCheckedAt = checkedAt;
                continue;
              }
              inst.status = remote.status || "Unknown";
              if (remote.internetChargeType) inst.internetChargeType = remote.internetChargeType;
              if (remote.publicIp) inst.publicIp = remote.publicIp;
              let ipv6 = remote.publicIpv6;
              if (!ipv6) {
                ipv6 = await this.aliyun.lookupInstanceIpv6(
                  acc.accessKeyId,
                  secret,
                  regionId,
                  inst.instanceId
                );
              }
              if (ipv6) inst.publicIpv6 = ipv6;
              if (!inst.name || inst.name === inst.instanceId) {
                inst.name = remote.name || inst.instanceId;
              }
              inst.lastError = "";
              inst.lastCheckedAt = checkedAt;
            }
          } catch (ecsErr) {
            const msg =
              "账号 " + acc.name + " 地域 " + regionId + " ECS 状态查询失败: " + (ecsErr.message || String(ecsErr));
            errors.push(msg);
            this.store.addLog("error", msg);
            const checkedAt = new Date().toISOString();
            for (let i = 0; i < regionInsts.length; i++) {
              regionInsts[i].lastError = ecsErr.message || String(ecsErr);
              regionInsts[i].lastCheckedAt = checkedAt;
            }
          }
        }

        // 3. Evaluate threshold breaker / alert via Komari's admin:sendNotification
        await this._checkAndNotify(acc, accInstances, clientByUuid, cfg);
      }

      this.store.data.lastPollAt = new Date().toISOString();
      // Drop Agent trackers of instances that turned out to be fixed bandwidth
      this.store.pruneClientTrackers();
      this.store.data.lastPollError = errors.length > 0 ? errors[0] : "";
      if (errors.length === 0) {
        if (dailyDate) {
          this.store.data.lastDailySyncDate = dailyDate;
        } else if (!targetAccountId && !targetInstanceId && polledAccounts > 0) {
          this.store.data.lastDailySyncDate = cstNowParts(new Date()).dateKey;
        }
      }
      this.store.save();
      this._liveDirty = false;
      if (historyDirty) {
        this.store.saveHistory();
      }

      return {
        skipped: false,
        polledAccounts,
        polledInstances,
        errors,
      };
    } finally {
      this._polling = false;
    }
  }

  /**
   * Traffic threshold evaluation (circuit breaker):
   *  - per instance, if its pool usage >= its threshold, resolve the effective
   *    action (notify | stop_notify) and stop mode (KeepCharging | StopCharging)
   *  - stop actions are idempotent per instance per billing month
   *  - a pool emits at most one threshold alert per billing month, plus one
   *    notification when instances are newly stopped by the breaker
   */
  async _checkAndNotify(acc, accInstances, clientByUuid, cfgOrPercent) {
    const cfg =
      cfgOrPercent && typeof cfgOrPercent === "object"
        ? cfgOrPercent
        : { default_alert_percent: cfgOrPercent };
    const defaultAlertPercent = clampPercent(
      cfg.default_alert_percent !== undefined ? cfg.default_alert_percent : 90
    );
    const enableAlert = cfg.enable_alert_notification !== false;
    const globalAction = cfg.threshold_action === "stop_notify" ? "stop_notify" : "notify";
    const globalStopMode = cfg.stop_mode === "StopCharging" ? "StopCharging" : "KeepCharging";
    const canNotify = enableAlert && this.server && typeof this.server.call === "function";

    // Group by pool so shared pools emit a single consolidated alert per billing month
    const byPool = new Map();
    for (let i = 0; i < accInstances.length; i++) {
      const inst = accInstances[i];
      if (!inst.maxTrafficGb || inst.maxTrafficGb <= 0) continue;
      // Fixed-bandwidth instances never take part in CDT alerts / circuit breaking
      if (!instanceUsesCdt(inst)) continue;
      const pKey = poolKeyOf(acc.id, inst.regionId);
      if (!byPool.has(pKey)) byPool.set(pKey, []);
      byPool.get(pKey).push(inst);
    }

    let dirty = false;
    for (const [pKey, list] of byPool.entries()) {
      const poolState = this.store.getPoolState(pKey);
      if (!poolState || poolState.error) continue;
      const usedGb = roundTo(getPoolTotalBytes(poolState) / GB_BYTES, 2);
      const billingMonth = poolState.billingMonth || cdtBillingMonth(new Date());
      const cls = pKey.slice(pKey.indexOf(":") + 1);
      const poolLabel = POOL_LABELS[cls] || cls;

      const triggeredList = [];
      for (let i = 0; i < list.length; i++) {
        const inst = list[i];
        const limitGb = Number(inst.maxTrafficGb || 0);
        if (limitGb <= 0) continue;
        const pct = (usedGb / limitGb) * 100;
        const threshold =
          inst.alertPercent !== null && inst.alertPercent !== undefined
            ? clampPercent(inst.alertPercent)
            : defaultAlertPercent;
        if (pct >= threshold) {
          triggeredList.push({
            inst,
            limitGb,
            pct: roundTo(pct, 1),
            threshold,
            action: resolveThresholdAction(inst, globalAction),
            stopMode: resolveStopMode(inst, globalStopMode),
          });
        }
      }
      if (triggeredList.length === 0) continue;

      // 1. Circuit breaker: stop instances whose effective action is stop_notify
      const stopEvents = [];
      for (let i = 0; i < triggeredList.length; i++) {
        const t = triggeredList[i];
        if (t.action !== "stop_notify") continue;
        const ev = await this._breakInstance(acc, t, billingMonth);
        if (ev) {
          dirty = true;
          if (ev.notify) stopEvents.push(ev);
        }
      }

      // 2. Notification (one threshold alert per pool per month + stop events)
      const alertKey = pKey + ":" + billingMonth;
      const needAlert = !this.store.hasAlertSent(alertKey);
      if (!needAlert && stopEvents.length === 0) continue;
      if (!canNotify) continue;

      const first = triggeredList[0];
      const boundClients = [];
      for (let i = 0; i < list.length; i++) {
        const uuid = list[i].komariClientUuid;
        if (uuid && clientByUuid && clientByUuid.has(uuid)) {
          boundClients.push(clientByUuid.get(uuid).raw);
        }
      }

      const instNames = list.map((i) => i.name || i.instanceId).join("、");
      let message =
        (stopEvents.some((e) => e.ok) ? "阿里云 CDT 流量熔断\n" : "阿里云 CDT 流量告警\n") +
        "账号: " + acc.name + " (" + poolLabel + ")\n" +
        "关联实例: " + instNames + "\n" +
        "当月已用: " + usedGb + " GB / " + first.limitGb + " GB (" + first.pct + "%，阈值 " + first.threshold + "%)\n" +
        "账单月: " + billingMonth;
      for (let i = 0; i < stopEvents.length; i++) {
        const ev = stopEvents[i];
        message +=
          "\n" +
          (ev.ok
            ? "已自动停机: " + ev.name + " (" + stopModeLabel(ev.stopMode) + ")"
            : "停机失败: " + ev.name + " - " + ev.error);
      }

      try {
        await this.server.call("admin:sendNotification", {
          event: {
            event: "Traffic",
            clients: boundClients,
            time: new Date().toISOString(),
            message,
            emoji: stopEvents.length > 0 ? "⛔" : "⚠️",
          },
        });
        if (needAlert) {
          this.store.markAlertSent(alertKey, {
            usedGb,
            limitGb: first.limitGb,
            percent: first.pct,
          });
        }
        dirty = true;
        this.store.addLog(
          "warn",
          "已通过 Komari 发送 CDT 流量" + (stopEvents.length > 0 ? "熔断" : "告警") + "通知: " +
            acc.name + " (" + poolLabel + ") " + usedGb + "GB/" + first.limitGb + "GB"
        );
      } catch (notifyErr) {
        this.store.addLog("error", "发送 Komari 通知失败: " + (notifyErr.message || String(notifyErr)));
      }
    }
    return dirty;
  }

  /**
   * Stop one instance at most once per billing month. Returns an event or null
   * when nothing was done (already handled / in progress / waiting to retry).
   */
  async _breakInstance(acc, t, billingMonth) {
    const inst = t.inst;
    const stopKey = inst.id + ":" + billingMonth;
    if (this._stoppingKeys.has(stopKey)) return null;
    const prev = this.store.getStopRecord(stopKey);
    const nowMs = Date.now();
    if (prev) {
      if (prev.ok || prev.skipped) return null;
      const attempts = Number(prev.attempts || 0);
      const lastMs = Date.parse(prev.lastAttemptAt || prev.stoppedAt || "") || 0;
      if (attempts >= STOP_MAX_ATTEMPTS || nowMs - lastMs < STOP_RETRY_INTERVAL_MS) return null;
    }

    const name = inst.name || inst.instanceId;
    const status = String(inst.status || "");
    if (status === "Stopped" || status === "Stopping") {
      this.store.markStopped(stopKey, {
        skipped: "already_stopped",
        instanceId: inst.instanceId,
        percent: t.pct,
      });
      this.store.addLog("info", "实例 " + name + " 已达熔断阈值，但当前已是 " + status + " 状态，跳过停机");
      return { notify: false };
    }

    let secret = "";
    try {
      secret = this.store.getAccountSecret(acc);
    } catch (_) {
      secret = "";
    }

    const attempts = prev ? Number(prev.attempts || 0) + 1 : 1;
    this._stoppingKeys.add(stopKey);
    try {
      if (!secret) throw new Error("账号未配置 AccessKey Secret");
      await this.aliyun.stopInstance(acc.accessKeyId, secret, inst.regionId, inst.instanceId, t.stopMode);
      const nowIso = new Date().toISOString();
      this.store.markStopped(stopKey, {
        ok: true,
        stoppedAt: nowIso,
        lastAttemptAt: nowIso,
        attempts,
        instanceId: inst.instanceId,
        stopMode: t.stopMode,
        percent: t.pct,
      });
      inst.status = "Stopping";
      inst.lastError = "";
      this.store.addLog(
        "warn",
        "流量熔断：已停机实例 " + name + " (" + inst.instanceId + ", " + stopModeLabel(t.stopMode) + ")，用量 " + t.pct + "% ≥ 阈值 " + t.threshold + "%"
      );
      return { notify: true, ok: true, name, stopMode: t.stopMode };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const nowIso = new Date().toISOString();
      // IncorrectInstanceStatus usually means it is already stopped/stopping
      if (err && /IncorrectInstanceStatus/i.test(String(err.code || msg))) {
        this.store.markStopped(stopKey, {
          skipped: "incorrect_status",
          lastAttemptAt: nowIso,
          attempts,
          instanceId: inst.instanceId,
          percent: t.pct,
        });
        this.store.addLog("info", "实例 " + name + " 当前状态不可停机，跳过: " + msg);
        return { notify: false };
      }
      this.store.markStopped(stopKey, {
        ok: false,
        error: msg,
        lastAttemptAt: nowIso,
        attempts,
        instanceId: inst.instanceId,
        stopMode: t.stopMode,
        percent: t.pct,
      });
      inst.lastError = "熔断停机失败: " + msg;
      this.store.addLog("error", "流量熔断：停机实例 " + name + " 失败 (第 " + attempts + " 次): " + msg);
      return { notify: attempts === 1, ok: false, name, error: msg };
    } finally {
      this._stoppingKeys.delete(stopKey);
    }
  }

  /**
   * Query BSS account balance and current-month cost for enabled accounts
   * and cache the results (CNY for China site, USD for international site).
   */
  async refreshBilling(options) {
    if (this._billing) return { skipped: true, reason: "already_running" };
    this._billing = true;
    try {
      const targetAccountId = options && options.accountId ? String(options.accountId) : "";
      let accounts = this.store.listAccounts().filter((a) => a.enabled !== false);
      if (targetAccountId) accounts = accounts.filter((a) => a.id === targetAccountId);
      const billingCycle = cdtBillingMonth(new Date());
      const errors = [];
      let updated = 0;

      for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        const prev = this.store.getBilling(acc.id) || {};
        let secret = "";
        try {
          secret = this.store.getAccountSecret(acc);
        } catch (_) {
          secret = "";
        }
        if (!secret) continue;

        const [balRes, billRes] = await Promise.allSettled([
          this.aliyun.queryAccountBalance(acc.accessKeyId, secret, acc.siteType),
          this.aliyun.queryBillOverview(acc.accessKeyId, secret, acc.siteType, billingCycle),
        ]);
        const next = {
          siteType: acc.siteType || "china",
          updatedAt: new Date().toISOString(),
        };
        const errs = [];
        if (balRes.status === "fulfilled") {
          next.balance = balRes.value.balance;
          next.currency = balRes.value.currency || prev.currency || "";
          next.balanceUpdatedAt = next.updatedAt;
        } else {
          errs.push("余额: " + billingErrorText(balRes.reason));
        }
        if (billRes.status === "fulfilled") {
          next.monthCost = billRes.value.monthCost;
          next.billingCycle = billRes.value.billingCycle || billingCycle;
          if (!next.currency) next.currency = billRes.value.currency || prev.currency || "";
          next.costUpdatedAt = next.updatedAt;
        } else {
          errs.push("账单: " + billingErrorText(billRes.reason));
        }
        next.error = errs.join("；");
        next.authError =
          errs.length > 0 &&
          [balRes, billRes].every((r) => r.status === "fulfilled" || isAuthError(r.reason));
        if (next.error) {
          errors.push(acc.name + " " + next.error);
          if (next.error !== prev.error) {
            this.store.addLog("error", "账号 " + acc.name + " 费用查询失败: " + next.error);
          }
        } else {
          updated++;
        }
        this.store.setBilling(acc.id, next);
      }

      this.store.data.lastBillingAt = new Date().toISOString();
      this.store.save();
      return { skipped: false, updated, errors };
    } finally {
      this._billing = false;
    }
  }
}

function isAuthError(err) {
  const text = String((err && (err.code || "")) + " " + (err && err.message ? err.message : err));
  return /NotAuthorized|Forbidden|NoPermission|InvalidAccessKeyId|SignatureDoesNotMatch/i.test(text);
}

function billingErrorText(err) {
  const msg = err && err.message ? err.message : String(err);
  if (/NotAuthorized|Forbidden|NoPermission/i.test(String((err && err.code) || "") + " " + msg)) {
    return "无费用中心权限，请为 RAM 用户授予 AliyunBSSReadOnlyAccess（" + msg + "）";
  }
  return msg;
}

function resolveThresholdAction(inst, globalAction) {
  const v = inst && inst.thresholdAction;
  return v === "notify" || v === "stop_notify" ? v : globalAction;
}

function resolveStopMode(inst, globalStopMode) {
  const v = inst && inst.stopMode;
  return v === "KeepCharging" || v === "StopCharging" ? v : globalStopMode;
}

function stopModeLabel(mode) {
  return mode === "StopCharging" ? "节省停机" : "普通停机";
}

module.exports = {
  MonitorService,
  buildOverview,
  buildPublicBindings,
  buildTrafficOverrides,
  fetchKomariLatestStatus,
  observeAgentStatusMap,
  getPoolTotalBytes,
  extractRawUpAndUptime,
  poolKeyOf,
  POOL_LABELS,
};

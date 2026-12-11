"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { SecretBox } = require("./crypto");
const { defaultTrafficLimitGb } = require("./aliyun");
const { instanceUsesCdt } = require("./compat");

const STORE_FILE = "store.json";
const HISTORY_FILE = "history.json";
const MAX_HISTORY_PER_POOL = 4500;
const MAX_LOGS = 200;

const DEFAULT_SETTINGS = {
  history_retention_days: 35,
  enable_alert_notification: true,
  default_alert_percent: 90,
  enable_frontend_inject: true,
  threshold_action: "notify",
  stop_mode: "KeepCharging",
  enable_billing: false,
};

const THRESHOLD_ACTIONS = ["notify", "stop_notify"];
const STOP_MODES = ["KeepCharging", "StopCharging"];
const CDT_MODES = ["auto", "cdt", "none"];

function pickEnum(val, allowed, fallback) {
  return allowed.indexOf(val) !== -1 ? val : fallback;
}

function normalizeOverride(val, allowed) {
  return allowed.indexOf(val) !== -1 ? val : null;
}

function parseBooleanSetting(val, fallback) {
  if (typeof val === "boolean") return val;
  if (val === "true" || val === 1 || val === "1") return true;
  if (val === "false" || val === 0 || val === "0") return false;
  return fallback;
}

function normalizeSettings(input, base) {
  const src = input && typeof input === "object" ? input : {};
  const fallback = Object.assign({}, DEFAULT_SETTINGS, base || {});

  const retentionRaw = Number(src.history_retention_days);
  const alertPctRaw = Number(src.default_alert_percent);

  return {
    history_retention_days:
      Number.isFinite(retentionRaw) && retentionRaw >= 1
        ? Math.floor(retentionRaw)
        : Math.max(1, Math.floor(Number(fallback.history_retention_days) || 35)),
    enable_alert_notification: parseBooleanSetting(
      src.enable_alert_notification,
      Boolean(fallback.enable_alert_notification)
    ),
    default_alert_percent:
      Number.isFinite(alertPctRaw) && alertPctRaw >= 1
        ? Math.min(100, Math.max(1, Math.round(alertPctRaw)))
        : Math.min(100, Math.max(1, Math.round(Number(fallback.default_alert_percent) || 90))),
    enable_frontend_inject: parseBooleanSetting(
      src.enable_frontend_inject,
      Boolean(fallback.enable_frontend_inject)
    ),
    threshold_action: pickEnum(
      src.threshold_action,
      THRESHOLD_ACTIONS,
      pickEnum(fallback.threshold_action, THRESHOLD_ACTIONS, "notify")
    ),
    stop_mode: pickEnum(
      src.stop_mode,
      STOP_MODES,
      pickEnum(fallback.stop_mode, STOP_MODES, "KeepCharging")
    ),
    enable_billing: parseBooleanSetting(src.enable_billing, Boolean(fallback.enable_billing)),
  };
}

function defaultStore() {
  return {
    version: 1,
    settings: null,
    accounts: [],
    instances: [],
    pools: {}, // key: `${accountId}:${trafficClass}` -> { baseBytes, agentDeltaBytes, usedBytes, usedGb, syncedAt, updatedAt, error, billingMonth }
    clientTrackers: {}, // key: komariClientUuid -> { poolKey, lastRawUp, lastUptime, updatedAt }
    alerts: {}, // key: `${scopeKey}:${billingMonth}` -> { sentAt, usedGb, limitGb, percent }
    stops: {}, // key: `${instanceRecordId}:${billingMonth}` -> { stoppedAt, stopMode, percent, ok, error }
    billing: {}, // key: accountId -> { balance, currency, monthCost, billingCycle, updatedAt, error }
    lastBillingAt: null,
    logs: [],
    lastPollAt: null,
    lastPollError: "",
    lastDailySyncDate: "",
  };
}

function defaultHistory() {
  return {
    version: 1,
    pools: {}, // key: `${accountId}:${trafficClass}` -> [{ ts, usedGb, billingMonth }]
  };
}

function generateId(prefix) {
  return prefix + "_" + crypto.randomBytes(6).toString("hex");
}

function readJsonSafe(filePath, fallbackFactory) {
  try {
    if (!fs.existsSync(filePath)) return fallbackFactory();
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw || !raw.trim()) return fallbackFactory();
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return fallbackFactory();
    return parsed;
  } catch (_) {
    return fallbackFactory();
  }
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = filePath + ".tmp";
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
}

/**
 * Persistent storage backed by JSON files inside Komari's __storageDir__
 * (which persists across plugin upgrades).
 */
class PluginStore {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.storePath = path.join(storageDir, STORE_FILE);
    this.historyPath = path.join(storageDir, HISTORY_FILE);
    this.secrets = new SecretBox(storageDir);
    this.data = Object.assign(defaultStore(), readJsonSafe(this.storePath, defaultStore));
    this.history = Object.assign(defaultHistory(), readJsonSafe(this.historyPath, defaultHistory));
    if (!Array.isArray(this.data.accounts)) this.data.accounts = [];
    if (!Array.isArray(this.data.instances)) this.data.instances = [];
    if (!this.data.pools || typeof this.data.pools !== "object") this.data.pools = {};
    if (!this.data.clientTrackers || typeof this.data.clientTrackers !== "object") {
      this.data.clientTrackers = {};
    }
    if (!this.data.alerts || typeof this.data.alerts !== "object") this.data.alerts = {};
    if (!this.data.stops || typeof this.data.stops !== "object") this.data.stops = {};
    if (!this.data.billing || typeof this.data.billing !== "object") this.data.billing = {};
    if (!Array.isArray(this.data.logs)) this.data.logs = [];
    if (typeof this.data.lastDailySyncDate !== "string") this.data.lastDailySyncDate = "";
    if (!this.history.pools || typeof this.history.pools !== "object") this.history.pools = {};
  }

  save() {
    writeJsonAtomic(this.storePath, this.data);
  }

  saveHistory() {
    writeJsonAtomic(this.historyPath, this.history);
  }

  hasSettings() {
    return Boolean(this.data.settings && typeof this.data.settings === "object");
  }

  getSettings() {
    return normalizeSettings(this.data.settings, DEFAULT_SETTINGS);
  }

  saveSettings(input) {
    const next = normalizeSettings(input, this.getSettings());
    this.data.settings = next;
    this.save();
    return next;
  }

  addLog(level, message, meta) {
    this.data.logs.unshift({
      ts: new Date().toISOString(),
      level: level || "info",
      message: String(message || ""),
      meta: meta || undefined,
    });
    if (this.data.logs.length > MAX_LOGS) {
      this.data.logs.length = MAX_LOGS;
    }
  }

  // ---- Accounts ----

  listAccounts() {
    return this.data.accounts.slice();
  }

  getAccount(id) {
    return this.data.accounts.find((a) => a.id === id) || null;
  }

  getAccountSecret(account) {
    if (!account || !account.accessKeySecretEnc) return "";
    return this.secrets.decrypt(account.accessKeySecretEnc);
  }

  saveAccount(input) {
    const now = new Date().toISOString();
    const id = input.id ? String(input.id).trim() : "";
    const name = String(input.name || "").trim();
    const accessKeyId = String(input.accessKeyId || "").trim();
    const rawSecret = typeof input.accessKeySecret === "string" ? input.accessKeySecret.trim() : "";
    const siteType = input.siteType === "international" ? "international" : "china";
    const remark = String(input.remark || "").trim();
    const enabled = input.enabled !== false;

    if (!accessKeyId) {
      throw new Error("AccessKey ID 不能为空");
    }

    if (id) {
      const existing = this.getAccount(id);
      if (!existing) throw new Error("账号不存在");
      existing.name = name || existing.name || accessKeyId;
      existing.accessKeyId = accessKeyId;
      if (rawSecret) {
        existing.accessKeySecretEnc = this.secrets.encrypt(rawSecret);
      }
      if (!existing.accessKeySecretEnc) {
        throw new Error("AccessKey Secret 不能为空");
      }
      existing.siteType = siteType;
      existing.remark = remark;
      existing.enabled = enabled;
      existing.updatedAt = now;
      this.save();
      return existing;
    }

    if (!rawSecret) {
      throw new Error("新增账号必须填写 AccessKey Secret");
    }

    const created = {
      id: generateId("acc"),
      name: name || accessKeyId,
      accessKeyId,
      accessKeySecretEnc: this.secrets.encrypt(rawSecret),
      siteType,
      remark,
      enabled,
      createdAt: now,
      updatedAt: now,
    };
    this.data.accounts.push(created);
    this.save();
    return created;
  }

  deleteAccount(id) {
    const idx = this.data.accounts.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    this.data.accounts.splice(idx, 1);
    this.data.instances = this.data.instances.filter((inst) => inst.accountId !== id);
    for (const key of Object.keys(this.data.pools)) {
      if (key.startsWith(id + ":")) delete this.data.pools[key];
    }
    for (const key of Object.keys(this.history.pools)) {
      if (key.startsWith(id + ":")) delete this.history.pools[key];
    }
    delete this.data.billing[id];
    this.pruneClientTrackers();
    this.save();
    this.saveHistory();
    return true;
  }

  // ---- ECS Instances ----

  listInstances() {
    return this.data.instances.slice();
  }

  getInstance(id) {
    return this.data.instances.find((i) => i.id === id) || null;
  }

  findInstanceByAliyunId(accountId, regionId, instanceId) {
    return (
      this.data.instances.find(
        (i) =>
          i.accountId === accountId &&
          i.regionId === regionId &&
          i.instanceId === instanceId
      ) || null
    );
  }

  saveInstance(input) {
    const now = new Date().toISOString();
    const id = input.id ? String(input.id).trim() : "";
    const accountId = String(input.accountId || "").trim();
    const regionId = String(input.regionId || "").trim();
    const instanceId = String(input.instanceId || "").trim();

    if (!accountId || !this.getAccount(accountId)) {
      throw new Error("请选择有效的阿里云账号");
    }
    if (!regionId) {
      throw new Error("地域 RegionId 不能为空");
    }
    if (!instanceId) {
      throw new Error("ECS 实例 ID 不能为空");
    }

    const hasExplicitLimit =
      input.maxTrafficGb !== undefined &&
      input.maxTrafficGb !== null &&
      input.maxTrafficGb !== "";
    const parsedLimit = hasExplicitLimit ? Number(input.maxTrafficGb) : NaN;
    const maxTrafficGb =
      Number.isFinite(parsedLimit) && parsedLimit >= 0
        ? parsedLimit
        : defaultTrafficLimitGb(regionId);
    const alertPercentRaw =
      input.alertPercent === "" || input.alertPercent === null || input.alertPercent === undefined
        ? null
        : Math.min(100, Math.max(1, Number(input.alertPercent)));
    const komariClientUuid = String(input.komariClientUuid || "").trim();
    const name = String(input.name || "").trim();
    const remark = String(input.remark || "").trim();
    const enabled = input.enabled !== false;
    const hasThresholdAction = Object.prototype.hasOwnProperty.call(input, "thresholdAction");
    const hasStopMode = Object.prototype.hasOwnProperty.call(input, "stopMode");
    const thresholdAction = normalizeOverride(input.thresholdAction, THRESHOLD_ACTIONS);
    const stopMode = normalizeOverride(input.stopMode, STOP_MODES);
    const hasCdtMode = Object.prototype.hasOwnProperty.call(input, "cdtMode");
    const cdtMode = CDT_MODES.indexOf(input.cdtMode) !== -1 ? input.cdtMode : "auto";
    const chargeType =
      typeof input.internetChargeType === "string" ? input.internetChargeType.trim() : "";

    if (id) {
      const existing = this.getInstance(id);
      if (!existing) throw new Error("实例不存在");
      if (hasThresholdAction) existing.thresholdAction = thresholdAction;
      if (hasStopMode) existing.stopMode = stopMode;
      if (hasCdtMode) existing.cdtMode = cdtMode;
      if (chargeType) existing.internetChargeType = chargeType;
      existing.accountId = accountId;
      existing.regionId = regionId;
      existing.instanceId = instanceId;
      existing.name = name || existing.name || instanceId;
      existing.maxTrafficGb = maxTrafficGb;
      existing.alertPercent = Number.isFinite(alertPercentRaw) ? alertPercentRaw : null;
      existing.komariClientUuid = komariClientUuid;
      existing.remark = remark;
      existing.enabled = enabled;
      if (typeof input.publicIp === "string" && input.publicIp) existing.publicIp = input.publicIp;
      if (typeof input.publicIpv6 === "string" && input.publicIpv6) existing.publicIpv6 = input.publicIpv6;
      if (typeof input.status === "string" && input.status) existing.status = input.status;
      existing.updatedAt = now;
      this.save();
      return existing;
    }

    const duplicate = this.findInstanceByAliyunId(accountId, regionId, instanceId);
    if (duplicate) {
      // Update existing record on re-import / discovery
      return this.saveInstance(Object.assign({}, duplicate, input, { id: duplicate.id }));
    }

    const created = {
      id: generateId("ecs"),
      accountId,
      regionId,
      instanceId,
      name: name || instanceId,
      maxTrafficGb,
      alertPercent: Number.isFinite(alertPercentRaw) ? alertPercentRaw : null,
      thresholdAction,
      stopMode,
      cdtMode,
      internetChargeType: chargeType,
      komariClientUuid,
      remark,
      enabled,
      status: String(input.status || "Unknown"),
      publicIp: String(input.publicIp || ""),
      publicIpv6: String(input.publicIpv6 || ""),
      lastError: "",
      lastCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.data.instances.push(created);
    this.save();
    return created;
  }

  deleteInstance(id) {
    const idx = this.data.instances.findIndex((i) => i.id === id);
    if (idx === -1) return false;
    this.data.instances.splice(idx, 1);
    this.pruneClientTrackers();
    this.save();
    return true;
  }

  // ---- Client Agent Delta Trackers ----

  getClientTracker(uuid) {
    if (!uuid) return null;
    return this.data.clientTrackers[uuid] || null;
  }

  setClientTracker(uuid, state) {
    if (!uuid) return;
    this.data.clientTrackers[uuid] = Object.assign({}, this.data.clientTrackers[uuid] || {}, state);
  }

  deleteClientTracker(uuid) {
    if (!uuid) return;
    delete this.data.clientTrackers[uuid];
  }

  pruneClientTrackers() {
    const activeUuids = new Set();
    for (let i = 0; i < this.data.instances.length; i++) {
      const inst = this.data.instances[i];
      if (inst && inst.enabled !== false && inst.komariClientUuid && instanceUsesCdt(inst)) {
        activeUuids.add(inst.komariClientUuid);
      }
    }
    for (const uuid of Object.keys(this.data.clientTrackers)) {
      if (!activeUuids.has(uuid)) {
        delete this.data.clientTrackers[uuid];
      }
    }
  }

  // ---- Pool Snapshots & History ----

  setPoolState(poolKey, state) {
    this.data.pools[poolKey] = Object.assign({}, this.data.pools[poolKey] || {}, state);
  }

  getPoolState(poolKey) {
    return this.data.pools[poolKey] || null;
  }

  appendPoolHistory(poolKey, point, retentionDays, minIntervalMs) {
    if (!this.history.pools[poolKey]) {
      this.history.pools[poolKey] = [];
    }
    const list = this.history.pools[poolKey];
    const last = list.length > 0 ? list[list.length - 1] : null;
    const elapsedMs = last ? Date.parse(point.ts) - Date.parse(last.ts) : Infinity;
    if (
      last &&
      last.billingMonth === point.billingMonth &&
      minIntervalMs > 0 &&
      elapsedMs >= 0 &&
      elapsedMs < minIntervalMs
    ) {
      return false;
    }
    // Deduplicate consecutive identical readings within 10 minutes to keep history compact
    if (
      last &&
      last.billingMonth === point.billingMonth &&
      Math.abs(last.usedGb - point.usedGb) < 0.0001 &&
      elapsedMs < 10 * 60 * 1000
    ) {
      return false;
    }
    list.push({
      ts: point.ts,
      usedGb: point.usedGb,
      billingMonth: point.billingMonth,
    });
    this.pruneHistory(poolKey, retentionDays);
    return true;
  }

  pruneHistory(poolKey, retentionDays) {
    const list = this.history.pools[poolKey];
    if (!Array.isArray(list)) return;
    const days = Math.max(1, Number(retentionDays || 35));
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const filtered = list.filter((item) => {
      const t = Date.parse(item.ts);
      return Number.isFinite(t) && t >= cutoff;
    });
    if (filtered.length > MAX_HISTORY_PER_POOL) {
      filtered.splice(0, filtered.length - MAX_HISTORY_PER_POOL);
    }
    this.history.pools[poolKey] = filtered;
  }

  getPoolHistory(poolKey, hours) {
    const list = this.history.pools[poolKey] || [];
    if (!hours || hours <= 0) return list.slice();
    const cutoff = Date.now() - hours * 3600 * 1000;
    return list.filter((item) => Date.parse(item.ts) >= cutoff);
  }

  hasAlertSent(alertKey) {
    return Boolean(this.data.alerts[alertKey]);
  }

  markAlertSent(alertKey, info) {
    this.data.alerts[alertKey] = Object.assign({ sentAt: new Date().toISOString() }, info || {});
  }

  // ---- Circuit breaker stop records ----

  getStopRecord(stopKey) {
    return this.data.stops[stopKey] || null;
  }

  markStopped(stopKey, info) {
    this.data.stops[stopKey] = Object.assign({ stoppedAt: new Date().toISOString() }, info || {});
  }

  // ---- Billing cache ----

  getBilling(accountId) {
    return this.data.billing[accountId] || null;
  }

  setBilling(accountId, state) {
    this.data.billing[accountId] = Object.assign({}, this.data.billing[accountId] || {}, state);
  }
}

module.exports = {
  PluginStore,
  defaultStore,
  defaultHistory,
  DEFAULT_SETTINGS,
  normalizeSettings,
  THRESHOLD_ACTIONS,
  STOP_MODES,
};

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { PluginStore } = require("./store");
const { AliyunClient, trafficClass, defaultTrafficLimitGb } = require("./aliyun");
const {
  MonitorService,
  buildOverview,
  buildPublicBindings,
  buildTrafficOverrides,
  poolKeyOf,
} = require("./monitor");
const { fetchKomariClients, matchInstanceToClients } = require("./matcher");
const { registerTrafficReplaceHooks } = require("./hooks");
const { cstNowParts } = require("./compat");

const ROUTE_PREFIX = "/api/ali-cdt";
const BILLING_INTERVAL_MS = 60 * 60 * 1000;

function readPluginVersion() {
  const candidates = [];
  if (typeof __dirname === "string" && __dirname) {
    candidates.push(path.join(__dirname, "..", "komari-plugin.json"));
  }
  candidates.push("komari-plugin.json");
  for (let i = 0; i < candidates.length; i++) {
    try {
      const raw = fs.readFileSync(candidates[i], "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch (_) {}
  }
  return "0.5.1";
}

const PLUGIN_VERSION = readPluginVersion();

function isAdminRequest(req) {
  const ctx = req && req.context;
  if (!ctx) return false;
  if (ctx.role === "admin") return true;
  const p = ctx.principal;
  if (p && Array.isArray(p.roles) && p.roles.indexOf("admin") !== -1) {
    return true;
  }
  return false;
}

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode || 200;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function parseJsonBody(req) {
  if (!req || !req.body) return {};
  if (typeof req.body === "object") return req.body;
  try {
    return JSON.parse(String(req.body));
  } catch (_) {
    throw new Error("请求体不是合法 JSON");
  }
}

function createPluginApp(deps) {
  const server = deps.server;
  const storageDir = deps.storageDir;
  const aliyun = deps.aliyun || new AliyunClient({ fetch: deps.fetch });
  const store = deps.store || new PluginStore(storageDir);
  const logger = deps.logger || console;
  const nowFn = typeof deps.now === "function" ? deps.now : () => new Date();

  let cachedClientNames = new Map();
  let cachedClientNamesAt = 0;

  async function migrateLegacyConfigIfNeeded() {
    if (store.hasSettings()) return store.getSettings();
    try {
      if (server && typeof server.getConfig === "function") {
        const cfg = await server.getConfig();
        if (cfg && typeof cfg === "object") {
          const keys = [
            "history_retention_days",
            "enable_alert_notification",
            "default_alert_percent",
            "enable_frontend_inject",
          ];
          const hasAny = keys.some((k) => Object.prototype.hasOwnProperty.call(cfg, k));
          if (hasAny) {
            return store.saveSettings(cfg);
          }
        }
      }
    } catch (err) {
      logger.warn("[ali-cdt] failed to read legacy plugin config:", err && err.message ? err.message : err);
    }
    return store.getSettings();
  }

  async function safeGetConfig() {
    return store.getSettings();
  }

  async function getClientNameMap() {
    const now = Date.now();
    if (now - cachedClientNamesAt < 60000 && cachedClientNames.size > 0) {
      return cachedClientNames;
    }
    try {
      const clients = await fetchKomariClients(server);
      const next = new Map();
      for (let i = 0; i < clients.length; i++) {
        if (clients[i].uuid) next.set(clients[i].uuid, clients[i].name || "");
      }
      cachedClientNames = next;
      cachedClientNamesAt = now;
    } catch (_) {}
    return cachedClientNames;
  }

  const monitor = new MonitorService({
    store,
    aliyun,
    server,
    getConfig: safeGetConfig,
  });

  let dailyRetryDate = "";
  let dailyRetryCount = 0;
  let dailyRetryAfterMs = 0;
  let unloaded = false;

  function triggerBillingRefresh(accountId) {
    if (unloaded) return;
    monitor.refreshBilling({ accountId: accountId || "" }).catch((err) => {
      logger.warn("[ali-cdt] billing refresh failed:", err && err.message ? err.message : err);
    });
  }

  function routeAdmin(method, subPath, handler) {
    server.route(method, ROUTE_PREFIX + "/admin" + subPath, (req, res) => {
      if (!isAdminRequest(req)) {
        sendJson(res, 401, { ok: false, error: "需要 Komari 管理员权限" });
        return;
      }
      Promise.resolve()
        .then(() => handler(req, res))
        .catch((err) => {
          const message = err && err.message ? err.message : String(err);
          const status = err && err.statusCode ? err.statusCode : 400;
          sendJson(res, status, { ok: false, error: message });
        });
    });
  }

  function load() {
    unloaded = false;

    // 1. Static asset mount for frontend inject script
    server.static(ROUTE_PREFIX + "/assets", "assets");

    // 2. Public safe endpoint for Komari detail-page inline CDT status
    server.route("GET", ROUTE_PREFIX + "/public/bindings", (req, res) => {
      Promise.all([safeGetConfig(), getClientNameMap()])
        .then(([cfg, nameMap]) => {
          const data = buildPublicBindings(store, cfg, nameMap);
          sendJson(res, 200, Object.assign({ ok: true }, data));
        })
        .catch((err) => {
          sendJson(res, 500, { ok: false, error: err && err.message ? err.message : String(err) });
        });
    });

    // 3. Admin APIs
    routeAdmin("GET", "/overview", async (_req, res) => {
      const cfg = await safeGetConfig();
      let komariClients = [];
      let komariError = "";
      try {
        komariClients = await fetchKomariClients(server);
      } catch (err) {
        komariError = err && err.message ? err.message : String(err);
      }
      const overview = buildOverview(store, komariClients, cfg);
      sendJson(res, 200, {
        ok: true,
        data: overview,
        config: cfg,
        polling: monitor.isPolling(),
        komariError,
      });
    });

    routeAdmin("POST", "/settings", async (req, res) => {
      const body = parseJsonBody(req);
      const before = store.getSettings();
      const saved = store.saveSettings(body);
      store.addLog("info", "已更新插件设置");
      store.save();
      if (saved.enable_billing && !before.enable_billing) {
        triggerBillingRefresh();
      }
      sendJson(res, 200, { ok: true, config: saved });
    });

    routeAdmin("GET", "/history", async (req, res) => {
      const query = (req && req.query) || {};
      const poolKey = String(query.pool_key || "").trim();
      const hours =
        query.hours !== undefined && query.hours !== "" ? Number(query.hours) : 168;
      if (!poolKey) {
        sendJson(res, 400, { ok: false, error: "缺少 pool_key 参数" });
        return;
      }
      const points = store.getPoolHistory(poolKey, Number.isFinite(hours) ? hours : 168);
      sendJson(res, 200, { ok: true, data: { poolKey, points } });
    });

    routeAdmin("POST", "/accounts/save", async (req, res) => {
      const body = parseJsonBody(req);
      const isNew = !String(body.id || "").trim();
      const saved = store.saveAccount(body);
      store.addLog("info", "保存阿里云账号: " + saved.name);
      store.save();

      let syncErrors = [];
      let synced = false;
      const cnPool = store.getPoolState(saved.id + ":china");
      const intlPool = store.getPoolState(saved.id + ":international");
      const needsInitialSync =
        saved.enabled !== false &&
        (isNew || !((cnPool && cnPool.syncedAt) || (intlPool && intlPool.syncedAt)));

      if (needsInitialSync) {
        try {
          const syncRes = await monitor.refreshAll({ accountId: saved.id, force: true });
          synced = Boolean(syncRes && !syncRes.skipped);
          syncErrors = (syncRes && syncRes.errors) || [];
          if (synced && syncErrors.length === 0) {
            if (!store.data.lastDailySyncDate && store.listAccounts().length === 1) {
              store.data.lastDailySyncDate = cstNowParts(nowFn()).dateKey;
            }
            store.addLog("info", "首次同步阿里云账号 CDT 流量完成: " + saved.name);
            store.save();
          }
        } catch (syncErr) {
          const msg = syncErr && syncErr.message ? syncErr.message : String(syncErr);
          syncErrors = [msg];
          logger.warn("[ali-cdt] initial account sync failed:", msg);
        }
      }
      if (saved.enabled !== false && store.getSettings().enable_billing) {
        triggerBillingRefresh(saved.id);
      }

      sendJson(res, 200, {
        ok: true,
        data: {
          id: saved.id,
          name: saved.name,
          accessKeyId: saved.accessKeyId,
          siteType: saved.siteType,
          enabled: saved.enabled,
          synced,
          syncErrors,
        },
      });
    });

    routeAdmin("POST", "/accounts/delete", async (req, res) => {
      const body = parseJsonBody(req);
      const id = String(body.id || "").trim();
      if (!id) throw new Error("缺少账号 id");
      const acc = store.getAccount(id);
      const deleted = store.deleteAccount(id);
      if (!deleted) throw new Error("账号不存在");
      store.addLog("info", "删除阿里云账号: " + (acc ? acc.name : id));
      store.save();
      sendJson(res, 200, { ok: true });
    });

    routeAdmin("POST", "/accounts/discover", async (req, res) => {
      const body = parseJsonBody(req);
      const accountId = String(body.accountId || "").trim();
      const acc = store.getAccount(accountId);
      if (!acc) throw new Error("账号不存在");
      const secret = store.getAccountSecret(acc);
      if (!secret) throw new Error("该账号未配置 AccessKey Secret");

      const regionIds = Array.isArray(body.regions)
        ? body.regions.map((r) => String(r).trim()).filter(Boolean)
        : typeof body.regions === "string" && body.regions.trim()
          ? body.regions
              .split(/[,，\s]+/)
              .map((r) => r.trim())
              .filter(Boolean)
          : null;

      const [discovery, komariClients] = await Promise.all([
        aliyun.discoverInstances(acc.accessKeyId, secret, regionIds),
        fetchKomariClients(server).catch(() => []),
      ]);

      const enriched = discovery.instances.map((item) => {
        const existing = store.findInstanceByAliyunId(acc.id, item.regionId, item.instanceId);
        const match = matchInstanceToClients(item, komariClients);
        return Object.assign({}, item, {
          trafficClass: trafficClass(item.regionId),
          defaultMaxTrafficGb: defaultTrafficLimitGb(item.regionId),
          alreadyAdded: Boolean(existing),
          existingId: existing ? existing.id : "",
          existingMaxTrafficGb: existing ? existing.maxTrafficGb : null,
          existingKomariClientUuid: existing ? existing.komariClientUuid : "",
          suggestedClientUuid: match.matchedClient ? match.matchedClient.uuid : "",
          suggestedClientName: match.matchedClient ? match.matchedClient.name : "",
          suggestedMatchType: match.matchType || "",
        });
      });

      store.addLog(
        "info",
        "扫描账号 " + acc.name + " 完成: 覆盖 " + discovery.regionsScanned + " 个地域，发现 " + enriched.length + " 台 ECS"
      );
      store.save();

      sendJson(res, 200, {
        ok: true,
        data: {
          accountId: acc.id,
          regionsScanned: discovery.regionsScanned,
          instances: enriched,
          errors: discovery.errors,
        },
      });
    });

    routeAdmin("POST", "/instances/save", async (req, res) => {
      const body = parseJsonBody(req);
      const saved = store.saveInstance(body);
      store.pruneClientTrackers();
      store.addLog("info", "保存 ECS 实例: " + saved.name + " (" + saved.instanceId + ")");
      store.save();

      // Anchor newly bound Komari node's current Agent upload counter as delta baseline
      await monitor.initClientTrackers();

      const pState = store.getPoolState(poolKeyOf(saved.accountId, saved.regionId));
      if (saved.enabled !== false && !(pState && pState.syncedAt)) {
        monitor.refreshAll({ accountId: saved.accountId, force: true }).catch((err) => {
          logger.warn("[ali-cdt] initial instance pool sync failed:", err && err.message ? err.message : err);
        });
      }

      sendJson(res, 200, { ok: true, data: saved });
    });

    routeAdmin("POST", "/instances/import", async (req, res) => {
      const body = parseJsonBody(req);
      const accountId = String(body.accountId || "").trim();
      const items = Array.isArray(body.instances) ? body.instances : [];
      if (!accountId || !store.getAccount(accountId)) {
        throw new Error("无效的阿里云账号");
      }
      if (items.length === 0) {
        throw new Error("请至少选择一台 ECS 实例");
      }

      const imported = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const saved = store.saveInstance({
          accountId,
          regionId: item.regionId,
          instanceId: item.instanceId,
          name: item.name || item.instanceId,
          maxTrafficGb:
            item.maxTrafficGb !== undefined && item.maxTrafficGb !== null && item.maxTrafficGb !== ""
              ? item.maxTrafficGb
              : defaultTrafficLimitGb(item.regionId),
          alertPercent: item.alertPercent !== undefined ? item.alertPercent : null,
          komariClientUuid: item.komariClientUuid || "",
          publicIp: item.publicIp || "",
          publicIpv6: item.publicIpv6 || "",
          status: item.status || "Unknown",
          internetChargeType: item.internetChargeType || "",
          remark: item.remark || "",
          enabled: true,
        });
        imported.push(saved);
      }
      store.pruneClientTrackers();
      store.addLog("info", "批量导入 " + imported.length + " 台 ECS 实例");
      store.save();

      // Immediately capture current Agent upload baselines so pre-bind traffic is never double-counted
      await monitor.initClientTrackers();

      // Only query Aliyun if this account's CDT pool has not been synced yet
      const needsPoolSync = imported.some((inst) => {
        const pState = store.getPoolState(poolKeyOf(accountId, inst.regionId));
        return !(pState && pState.syncedAt);
      });
      if (body.refreshAfter !== false && needsPoolSync) {
        monitor.refreshAll({ accountId, force: true }).catch((err) => {
          logger.warn("[ali-cdt] post-import refresh failed:", err && err.message ? err.message : err);
        });
      }

      sendJson(res, 200, { ok: true, data: { count: imported.length, instances: imported } });
    });

    routeAdmin("POST", "/instances/delete", async (req, res) => {
      const body = parseJsonBody(req);
      const id = String(body.id || "").trim();
      if (!id) throw new Error("缺少实例 id");
      const inst = store.getInstance(id);
      const deleted = store.deleteInstance(id);
      if (!deleted) throw new Error("实例不存在");
      store.addLog("info", "删除 ECS 实例: " + (inst ? inst.name : id));
      store.save();
      sendJson(res, 200, { ok: true });
    });

    routeAdmin("POST", "/refresh", async (req, res) => {
      const body = parseJsonBody(req);
      const result = await monitor.refreshAll({
        force: true,
        accountId: body.accountId || "",
        instanceId: body.instanceId || "",
      });
      if (!body.instanceId && store.getSettings().enable_billing) {
        try {
          await monitor.refreshBilling({ accountId: body.accountId || "" });
        } catch (billErr) {
          logger.warn("[ali-cdt] billing refresh failed:", billErr && billErr.message ? billErr.message : billErr);
        }
      }
      sendJson(res, 200, { ok: true, data: result });
    });

    // 4. Register plugin-owned JSON-RPC helper
    if (typeof server.registerRPC === "function") {
      server.registerRPC("plugin:aliCdtSummary", () => {
        return buildPublicBindings(store, { enable_frontend_inject: true });
      });
    }

    // 5. Replace bound nodes' native traffic quota on frontend APIs & WebSockets
    //    and feed live Agent upload deltas into each account's shared CDT pool
    registerTrafficReplaceHooks(
      server,
      () => {
        if (unloaded) return null;
        return buildTrafficOverrides(store, store.getSettings());
      },
      (statusMap) => {
        if (unloaded) return;
        monitor.observeLiveStatus(statusMap);
      }
    );

    // 6. Inject lightweight frontend script for card /CDT badge & detail-page inline CDT display
    server.injectHTML(
      "",
      '<script src="' + ROUTE_PREFIX + "/assets/inject.js?v=" + encodeURIComponent(PLUGIN_VERSION) + '" defer></script>'
    );

    // 7. Scheduler (ticks every 1m):
    //    - Daily 00:01 CST (UTC+8): sync real Aliyun CDT baseline & reset daily Agent deltas
    //    - Every minute: read local Komari in-memory Agent upload deltas (zero Aliyun API calls)
    server.cron("@every 1m", () => {
      if (unloaded) return;
      const now = nowFn();
      const nowMs = now.getTime();
      const cst = cstNowParts(now);

      if (dailyRetryDate !== cst.dateKey) {
        dailyRetryDate = cst.dateKey;
        dailyRetryCount = 0;
        dailyRetryAfterMs = 0;
      }

      const hasEnabledAccount = store.listAccounts().some((a) => a.enabled !== false);

      // Hourly BSS balance / month-cost cache refresh (optional)
      if (hasEnabledAccount && store.getSettings().enable_billing) {
        const lastBillingMs = Date.parse(store.data.lastBillingAt || "") || 0;
        if (nowMs - lastBillingMs >= BILLING_INTERVAL_MS) {
          triggerBillingRefresh();
        }
      }
      const shouldDailySync =
        hasEnabledAccount &&
        (cst.hour > 0 || cst.minute >= 1) &&
        store.data.lastDailySyncDate !== cst.dateKey &&
        dailyRetryCount < 3 &&
        nowMs >= dailyRetryAfterMs;

      if (shouldDailySync && !monitor.isPolling()) {
        monitor
          .refreshAll({ force: true, dailyDate: cst.dateKey })
          .then((res) => {
            if (unloaded || !res || res.skipped) return;
            if (res.errors && res.errors.length > 0) {
              dailyRetryCount++;
              dailyRetryAfterMs = nowMs + 15 * 60 * 1000;
              if (dailyRetryCount >= 3) {
                store.data.lastDailySyncDate = cst.dateKey;
                store.addLog("warn", "今日 00:01 阿里云 CDT 同步重试已达上限，将于明日再次同步");
                store.save();
              }
            } else {
              dailyRetryCount = 0;
              dailyRetryAfterMs = 0;
              store.addLog("info", "每日 00:01 定时同步阿里云 CDT 流量完成");
              store.save();
            }
          })
          .catch((err) => {
            dailyRetryCount++;
            dailyRetryAfterMs = nowMs + 15 * 60 * 1000;
            logger.error("[ali-cdt] daily 00:01 sync failed:", err && err.message ? err.message : err);
          });
        return;
      }

      if (!monitor.isPolling()) {
        monitor.sampleAgentTraffic().catch((err) => {
          logger.warn("[ali-cdt] agent traffic sampling failed:", err && err.message ? err.message : err);
        });
      }
    });

    logger.info("[ali-cdt] plugin loaded, storageDir=" + storageDir);
    return migrateLegacyConfigIfNeeded().then(() => undefined);
  }

  function unload() {
    unloaded = true;
    try {
      store.save();
    } catch (_) {}
    logger.info("[ali-cdt] plugin unloaded");
  }

  return {
    load,
    unload,
    store,
    monitor,
    aliyun,
  };
}

module.exports = {
  createPluginApp,
  isAdminRequest,
  ROUTE_PREFIX,
};

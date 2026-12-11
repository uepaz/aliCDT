"use strict";

const crypto = require("node:crypto");
const { cdtBillingMonth, formatAliyunTimestamp, roundTo, sleep } = require("./compat");

const CDT_HOST = "cdt.aliyuncs.com";
const CDT_VERSION = "2021-08-13";
const ECS_VERSION = "2014-05-26";
const BSS_VERSION = "2017-12-14";
const BSS_ENDPOINTS = {
  china: { host: "business.aliyuncs.com", regionId: "cn-hangzhou", currency: "CNY" },
  international: { host: "business.ap-southeast-1.aliyuncs.com", regionId: "ap-southeast-1", currency: "USD" },
};

function bssEndpoint(siteType) {
  return siteType === "international" ? BSS_ENDPOINTS.international : BSS_ENDPOINTS.china;
}

/** Parse Aliyun money strings like "1,234.56" into a number (null if invalid). */
function parseMoney(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

function parseAccountBalanceResponse(result, fallbackCurrency) {
  const data = (result && result.Data) || {};
  return {
    balance: parseMoney(data.AvailableAmount),
    cashBalance: parseMoney(data.AvailableCashAmount),
    creditAmount: parseMoney(data.CreditAmount),
    currency: String(data.Currency || fallbackCurrency || "").trim(),
  };
}

function parseBillOverviewResponse(result, fallbackCurrency) {
  const data = (result && result.Data) || {};
  const items = nestedArray(data, ["Items", "Item"]);
  let total = 0;
  let currency = "";
  for (let i = 0; i < items.length; i++) {
    const amount = parseMoney(items[i].PretaxAmount);
    if (amount !== null) total += amount;
    if (!currency && items[i].Currency) currency = String(items[i].Currency).trim();
  }
  return {
    monthCost: roundTo(total, 2),
    currency: currency || String(fallbackCurrency || ""),
    billingCycle: String(data.BillingCycle || ""),
    itemCount: items.length,
  };
}
const DEFAULT_REQUEST_TIMEOUT_MS = 15000;

/**
 * Alibaba Cloud RPC v2 percent encoding (POP encoding).
 * Matches RFC 3986: encodes !'()* and keeps -_.~ unencoded.
 */
function percentEncode(str) {
  return encodeURIComponent(String(str))
    .replace(/!/g, "%21")
    .replace(/'/g, "%27")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/\*/g, "%2A")
    .replace(/%7E/gi, "~");
}

/**
 * Compute Alibaba Cloud RPC v2 HMAC-SHA1 Signature.
 */
function signParams(params, accessKeySecret, method) {
  const httpMethod = String(method || "POST").toUpperCase();
  const keys = Object.keys(params)
    .filter((k) => k !== "Signature")
    .sort();
  const canonical = keys
    .map((k) => percentEncode(k) + "=" + percentEncode(params[k]))
    .join("&");
  const stringToSign = httpMethod + "&" + percentEncode("/") + "&" + percentEncode(canonical);
  return crypto
    .createHmac("sha1", String(accessKeySecret) + "&")
    .update(stringToSign)
    .digest("base64");
}

/**
 * Map an Aliyun RegionId to its CDT billing pool:
 *   cn-* (excluding cn-hongkong) -> "china"
 *   everything else              -> "international"
 */
function trafficClass(regionId) {
  const trimmed = String(regionId || "").trim().toLowerCase();
  if (trimmed.startsWith("cn-") && trimmed !== "cn-hongkong") {
    return "china";
  }
  return "international";
}

/**
 * Default Aliyun CDT monthly free-tier quota (GB) by region:
 *   - Mainland China (cn-* excluding cn-hongkong): 20 GB
 *   - Hong Kong & Overseas: 200 GB
 */
function defaultTrafficLimitGb(regionId) {
  return trafficClass(regionId) === "china" ? 20 : 200;
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    if (Array.isArray(value.Item)) return value.Item;
    if (value.Item && typeof value.Item === "object") return [value.Item];
  }
  return [];
}

function nestedArray(obj, pathKeys) {
  let cur = obj;
  for (let i = 0; i < pathKeys.length; i++) {
    if (!cur || typeof cur !== "object") return [];
    cur = cur[pathKeys[i]];
  }
  if (Array.isArray(cur)) return cur;
  if (cur && typeof cur === "object") return [cur];
  return [];
}

function firstAddress(value) {
  if (!value) return "";
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = firstAddress(value[i]);
      if (found) return found;
    }
    return "";
  }
  if (typeof value === "object") {
    const keys = ["IpAddress", "Ipv6Address", "Address"];
    for (let i = 0; i < keys.length; i++) {
      const found = firstAddress(value[keys[i]]);
      if (found) return found;
    }
  }
  return "";
}

function extractInterfaceIpv6(interfaces) {
  const list = Array.isArray(interfaces) ? interfaces : [];
  for (const wantPrimary of [true, false]) {
    for (let i = 0; i < list.length; i++) {
      const nic = list[i];
      if (!nic || typeof nic !== "object") continue;
      const isPrimary = String(nic.Type || "") === "Primary";
      if (isPrimary !== wantPrimary) continue;
      const sets = nestedArray(nic, ["Ipv6Sets", "Ipv6Set"]);
      for (let j = 0; j < sets.length; j++) {
        const entry = sets[j];
        if (entry && entry.Primary === true) {
          const ip = firstAddress(entry);
          if (ip) return ip;
        }
      }
      const fallback = firstAddress(sets);
      if (fallback) return fallback;
    }
  }
  return "";
}

function parseInstanceObject(inst, fallbackRegionId) {
  const publicIp =
    firstAddress(inst.EipAddress) ||
    firstAddress(inst.PublicIpAddress) ||
    "";
  let publicIpv6 =
    firstAddress(inst.Ipv6Address) ||
    firstAddress(inst.Ipv6Addresses) ||
    "";
  if (!publicIpv6) {
    const nics = nestedArray(inst, ["NetworkInterfaces", "NetworkInterface"]).concat(
      nestedArray(inst, ["NetworkInterface"])
    );
    publicIpv6 = extractInterfaceIpv6(nics);
  }
  // EIP has its own billing method which overrides the instance's fixed public IP billing
  const eip = inst.EipAddress && typeof inst.EipAddress === "object" ? inst.EipAddress : null;
  const eipIp = firstAddress(eip);
  const eipChargeType = eip && eipIp ? String(eip.InternetChargeType || "").trim() : "";
  return {
    instanceId: String(inst.InstanceId || ""),
    name: String(inst.InstanceName || inst.HostName || inst.InstanceId || ""),
    regionId: String(inst.RegionId || fallbackRegionId || ""),
    status: String(inst.Status || "Unknown"),
    publicIp,
    publicIpv6,
    instanceType: String(inst.InstanceType || ""),
    internetChargeType: eipChargeType || String(inst.InternetChargeType || ""),
  };
}

/**
 * Parse ListCdtInternetTraffic response into { chinaBytes, internationalBytes, chinaGb, internationalGb, details }.
 */
function parseCdtTrafficResponse(result) {
  let items = asArray(result && result.TrafficDetails);
  if (items.length === 0 && result && result.Data && typeof result.Data === "object") {
    items = asArray(result.Data.TrafficDetails);
  }
  if (!items) {
    throw new Error("CDT 响应缺少 TrafficDetails 字段");
  }
  let chinaBytes = 0;
  let internationalBytes = 0;
  const details = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    const region = String(item.BusinessRegionId || "").trim();
    const bytes = Number(item.Traffic);
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new Error("CDT 流量数值异常: " + String(item.Traffic));
    }
    const cls = trafficClass(region);
    if (cls === "china") chinaBytes += bytes;
    else internationalBytes += bytes;
    details.push({
      businessRegionId: region,
      trafficClass: cls,
      bytes,
      gb: roundTo(bytes / (1024 * 1024 * 1024), 4),
    });
  }
  const GB = 1024 * 1024 * 1024;
  return {
    chinaBytes,
    internationalBytes,
    chinaGb: roundTo(chinaBytes / GB, 4),
    internationalGb: roundTo(internationalBytes / GB, 4),
    details,
  };
}

function isSuccessCode(code) {
  const norm = String(code || "").trim().toLowerCase();
  return norm === "" || norm === "ok" || norm === "200" || norm === "success";
}

function isRetryableError(statusCode, code, message) {
  if (statusCode >= 500 || statusCode === 429) return true;
  const lc = String(code || "").toLowerCase();
  if (lc.includes("throttl") || lc.includes("serviceunavailable")) return true;
  const combined = (lc + " " + String(message || "").toLowerCase()).replace(/\s+/g, "");
  if (
    combined.includes("timestamp") &&
    (combined.includes("expired") || combined.includes("notsupplied") || combined.includes("missing"))
  ) {
    return true;
  }
  return false;
}

class AliyunClient {
  constructor(options) {
    const opts = options || {};
    this.fetchFn = opts.fetch || globalThis.fetch;
    this.timeoutMs = opts.timeoutMs || DEFAULT_REQUEST_TIMEOUT_MS;
    this.nowFn = opts.now || (() => new Date());
    this.trafficCache = new Map();
    this.trafficCacheTtlMs = opts.trafficCacheTtlMs !== undefined ? opts.trafficCacheTtlMs : 45000;
  }

  async call(accessKeyId, accessKeySecret, regionId, host, version, action, extras) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this._callOnce(
          accessKeyId,
          accessKeySecret,
          regionId,
          host,
          version,
          action,
          extras
        );
      } catch (err) {
        lastErr = err;
        if (!err || !err.retryable || attempt === 2) {
          throw err;
        }
        await sleep((1 << attempt) * 300 + attempt * 100);
      }
    }
    throw lastErr;
  }

  async _callOnce(accessKeyId, accessKeySecret, regionId, host, version, action, extras) {
    const params = {
      AccessKeyId: String(accessKeyId).trim(),
      Action: action,
      Format: "JSON",
      RegionId: regionId,
      SignatureMethod: "HMAC-SHA1",
      SignatureNonce: crypto.randomBytes(16).toString("hex"),
      SignatureVersion: "1.0",
      Timestamp: formatAliyunTimestamp(this.nowFn()),
      Version: version,
    };
    if (extras && typeof extras === "object") {
      for (const key of Object.keys(extras)) {
        if (extras[key] !== undefined && extras[key] !== null) {
          params[key] = String(extras[key]);
        }
      }
    }
    params.Signature = signParams(params, accessKeySecret, "POST");

    const formBody = Object.keys(params)
      .map((k) => encodeURIComponent(k) + "=" + encodeURIComponent(params[k]))
      .join("&");

    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;

    let resp;
    try {
      resp = await this.fetchFn("https://" + host + "/", {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formBody,
        signal: controller ? controller.signal : undefined,
      });
    } catch (netErr) {
      if (timer) clearTimeout(timer);
      const err = new Error("阿里云 " + action + " 请求失败: " + (netErr && netErr.message ? netErr.message : String(netErr)));
      err.retryable = true;
      throw err;
    }
    if (timer) clearTimeout(timer);

    const rawText = await resp.text();
    let json = null;
    try {
      json = JSON.parse(rawText);
    } catch (_) {
      const err = new Error("阿里云 " + action + " 返回非 JSON 响应 (HTTP " + resp.status + ")");
      err.retryable = resp.status >= 500;
      throw err;
    }

    if (resp.status >= 400) {
      const code = json && json.Code ? String(json.Code) : "";
      const msg = json && json.Message ? String(json.Message) : rawText.slice(0, 200);
      const err = new Error("阿里云 " + action + " HTTP " + resp.status + (code ? " [" + code + "]" : "") + ": " + msg);
      err.retryable = isRetryableError(resp.status, code, msg);
      err.code = code;
      throw err;
    }

    if (json && json.Code && !isSuccessCode(json.Code)) {
      const code = String(json.Code);
      const msg = String(json.Message || "");
      const err = new Error("阿里云 " + action + " [" + code + "]: " + msg);
      err.retryable = isRetryableError(resp.status, code, msg);
      err.code = code;
      throw err;
    }

    return json;
  }

  /**
   * Query account-level CDT internet traffic (both domestic & overseas pools).
   */
  async getAccountTraffic(accessKeyId, accessKeySecret, options) {
    const force = Boolean(options && options.force);
    const cacheKey = String(accessKeyId).trim();
    const now = this.nowFn();
    const nowMs = now.getTime();
    const currentMonth = cdtBillingMonth(now);

    if (!force && this.trafficCacheTtlMs > 0) {
      const cached = this.trafficCache.get(cacheKey);
      if (
        cached &&
        nowMs - cached.tsMs < this.trafficCacheTtlMs &&
        cached.billingMonth === currentMonth
      ) {
        return cached.value;
      }
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const start = this.nowFn();
      const result = await this.call(
        accessKeyId,
        accessKeySecret,
        "cn-hongkong",
        CDT_HOST,
        CDT_VERSION,
        "ListCdtInternetTraffic",
        null
      );
      const end = this.nowFn();
      const startMonth = cdtBillingMonth(start);
      const endMonth = cdtBillingMonth(end);
      if (startMonth !== endMonth) {
        if (attempt === 0) continue;
        throw new Error("CDT 流量查询跨越账单月边界，已跳过本次快照");
      }
      const parsed = parseCdtTrafficResponse(result);
      const value = Object.assign({}, parsed, {
        billingMonth: startMonth,
        queriedAt: start.toISOString(),
      });
      this.trafficCache.set(cacheKey, {
        tsMs: start.getTime(),
        billingMonth: startMonth,
        value,
      });
      return value;
    }
    throw new Error("CDT 流量查询跨越账单月边界");
  }

  async describeRegions(accessKeyId, accessKeySecret) {
    const result = await this.call(
      accessKeyId,
      accessKeySecret,
      "cn-hangzhou",
      "ecs.cn-hangzhou.aliyuncs.com",
      ECS_VERSION,
      "DescribeRegions",
      null
    );
    const regions = nestedArray(result, ["Regions", "Region"]);
    return regions
      .map((r) => ({
        regionId: String(r.RegionId || "").trim(),
        localName: String(r.LocalName || r.RegionId || "").trim(),
        endpoint: String(r.RegionEndpoint || ("ecs." + r.RegionId + ".aliyuncs.com")).trim(),
      }))
      .filter((r) => Boolean(r.regionId));
  }

  async describeInstancesInRegion(accessKeyId, accessKeySecret, regionId, instanceIds) {
    const host = "ecs." + regionId + ".aliyuncs.com";
    const extras = {
      RegionId: regionId,
      PageSize: "100",
      "AdditionalAttributes.1": "NETWORK_PRIMARY_ENI_IP",
    };
    if (Array.isArray(instanceIds) && instanceIds.length > 0) {
      extras.InstanceIds = JSON.stringify(instanceIds);
    }

    const collected = [];
    let pageNumber = 1;
    while (pageNumber <= 10) {
      extras.PageNumber = String(pageNumber);
      const result = await this.call(
        accessKeyId,
        accessKeySecret,
        regionId,
        host,
        ECS_VERSION,
        "DescribeInstances",
        extras
      );
      const list = nestedArray(result, ["Instances", "Instance"]);
      for (let i = 0; i < list.length; i++) {
        collected.push(parseInstanceObject(list[i], regionId));
      }
      const totalCount = Number(result.TotalCount || 0);
      if (list.length === 0 || collected.length >= totalCount || list.length < 100) {
        break;
      }
      pageNumber++;
    }
    return collected;
  }

  /**
   * Optional ENI lookup for IPv6 when DescribeInstances did not include it.
   * Non-fatal: returns "" on permission error or timeout.
   */
  async lookupInstanceIpv6(accessKeyId, accessKeySecret, regionId, instanceId) {
    const host = "ecs." + regionId + ".aliyuncs.com";
    const extras = {
      RegionId: regionId,
      InstanceId: instanceId,
      MaxResults: "100",
    };
    try {
      const result = await this.call(
        accessKeyId,
        accessKeySecret,
        regionId,
        host,
        ECS_VERSION,
        "DescribeNetworkInterfaces",
        extras
      );
      const nics = nestedArray(result, ["NetworkInterfaceSets", "NetworkInterfaceSet"]).filter(
        (nic) => !nic.InstanceId || String(nic.InstanceId) === String(instanceId)
      );
      return extractInterfaceIpv6(nics);
    } catch (_) {
      return "";
    }
  }

  /**
   * Stop an ECS instance. stoppedMode: "KeepCharging" (normal) | "StopCharging" (economical).
   */
  async stopInstance(accessKeyId, accessKeySecret, regionId, instanceId, stoppedMode) {
    const mode = stoppedMode === "StopCharging" ? "StopCharging" : "KeepCharging";
    return this.call(
      accessKeyId,
      accessKeySecret,
      regionId,
      "ecs." + regionId + ".aliyuncs.com",
      ECS_VERSION,
      "StopInstance",
      {
        InstanceId: instanceId,
        StoppedMode: mode,
        ForceStop: "false",
      }
    );
  }

  /** BSS QueryAccountBalance (china: CNY, international: USD). */
  async queryAccountBalance(accessKeyId, accessKeySecret, siteType) {
    const ep = bssEndpoint(siteType);
    const result = await this.call(
      accessKeyId,
      accessKeySecret,
      ep.regionId,
      ep.host,
      BSS_VERSION,
      "QueryAccountBalance",
      null
    );
    return parseAccountBalanceResponse(result, ep.currency);
  }

  /** BSS QueryBillOverview for a billing cycle (YYYY-MM); sums PretaxAmount. */
  async queryBillOverview(accessKeyId, accessKeySecret, siteType, billingCycle) {
    const ep = bssEndpoint(siteType);
    const result = await this.call(
      accessKeyId,
      accessKeySecret,
      ep.regionId,
      ep.host,
      BSS_VERSION,
      "QueryBillOverview",
      { BillingCycle: billingCycle }
    );
    const parsed = parseBillOverviewResponse(result, ep.currency);
    if (!parsed.billingCycle) parsed.billingCycle = billingCycle;
    return parsed;
  }

  /**
   * Discover ECS instances across specified regions (or all regions via DescribeRegions).
   */
  async discoverInstances(accessKeyId, accessKeySecret, regionIds) {
    let targetRegions = [];
    if (Array.isArray(regionIds) && regionIds.length > 0) {
      targetRegions = regionIds.map((r) => String(r).trim()).filter(Boolean);
    } else {
      const regions = await this.describeRegions(accessKeyId, accessKeySecret);
      targetRegions = regions.map((r) => r.regionId);
    }

    const found = [];
    const errors = [];
    const concurrency = 5;
    let cursor = 0;

    async function worker(client) {
      while (cursor < targetRegions.length) {
        const idx = cursor++;
        const regionId = targetRegions[idx];
        try {
          const items = await client.describeInstancesInRegion(
            accessKeyId,
            accessKeySecret,
            regionId,
            null
          );
          for (let i = 0; i < items.length; i++) {
            found.push(items[i]);
          }
        } catch (err) {
          errors.push({
            regionId,
            message: err && err.message ? err.message : String(err),
          });
        }
      }
    }

    const workers = [];
    const workerCount = Math.min(concurrency, Math.max(1, targetRegions.length));
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker(this));
    }
    await Promise.all(workers);

    found.sort((a, b) => (a.regionId + ":" + a.instanceId).localeCompare(b.regionId + ":" + b.instanceId));
    return {
      regionsScanned: targetRegions.length,
      instances: found,
      errors,
    };
  }
}

module.exports = {
  AliyunClient,
  percentEncode,
  signParams,
  trafficClass,
  defaultTrafficLimitGb,
  parseCdtTrafficResponse,
  parseInstanceObject,
  extractInterfaceIpv6,
  bssEndpoint,
  parseMoney,
  parseAccountBalanceResponse,
  parseBillOverviewResponse,
};

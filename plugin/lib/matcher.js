"use strict";

const { normalizeIP } = require("./compat");

/**
 * Fetch Komari managed nodes via system RPC `admin:listClients`.
 */
async function fetchKomariClients(serverModule) {
  if (!serverModule || typeof serverModule.call !== "function") {
    return [];
  }
  const raw = await serverModule.call("admin:listClients");
  if (!Array.isArray(raw)) return [];
  return raw.map((c) => ({
    uuid: String(c.uuid || ""),
    name: String(c.name || c.uuid || ""),
    ipv4: String(c.ipv4 || "").trim(),
    ipv6: String(c.ipv6 || "").trim(),
    region: String(c.region || ""),
    group: String(c.group || ""),
    tags: String(c.tags || ""),
    hidden: Boolean(c.hidden),
    trafficLimit: Number(c.traffic_limit || 0),
    trafficLimitType: String(c.traffic_limit_type || ""),
    raw: c,
  }));
}

/**
 * Suggest a Komari Client binding for an ECS instance by comparing public IPv4/IPv6.
 */
function matchInstanceToClients(instance, clients) {
  const list = Array.isArray(clients) ? clients : [];
  const targetV4 = normalizeIP(instance && instance.publicIp);
  const targetV6 = normalizeIP(instance && instance.publicIpv6);

  let matched = null;
  let matchType = null;

  if (targetV4) {
    for (let i = 0; i < list.length; i++) {
      if (normalizeIP(list[i].ipv4) === targetV4) {
        matched = list[i];
        matchType = "ipv4";
        break;
      }
    }
  }

  if (!matched && targetV6) {
    for (let i = 0; i < list.length; i++) {
      if (normalizeIP(list[i].ipv6) === targetV6) {
        matched = list[i];
        matchType = "ipv6";
        break;
      }
    }
  }

  return {
    matchedClient: matched,
    matchType,
  };
}

module.exports = {
  fetchKomariClients,
  matchInstanceToClients,
};

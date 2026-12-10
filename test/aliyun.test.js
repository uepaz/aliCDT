"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  AliyunClient,
  percentEncode,
  signParams,
  trafficClass,
  defaultTrafficLimitGb,
  parseCdtTrafficResponse,
  parseInstanceObject,
} = require("../plugin/lib/aliyun");

test("percentEncode adheres to Alibaba Cloud RFC 3986 POP encoding", () => {
  assert.equal(percentEncode("a b*c~d!e'f(g)h"), "a%20b%2Ac~d%21e%27f%28g%29h");
  assert.equal(percentEncode("2026-01-02T03:04:05Z"), "2026-01-02T03%3A04%3A05Z");
});

test("signParams generates deterministic HMAC-SHA1 signature", () => {
  const params = {
    AccessKeyId: "testid",
    Action: "DescribeRegions",
    Format: "JSON",
    RegionId: "cn-hangzhou",
    SignatureMethod: "HMAC-SHA1",
    SignatureNonce: "nonce-123",
    SignatureVersion: "1.0",
    Timestamp: "2026-01-01T00:00:00Z",
    Version: "2014-05-26",
  };
  const sig1 = signParams(params, "testsecret", "POST");
  const sig2 = signParams(Object.assign({ Signature: "ignored" }, params), "testsecret", "POST");
  assert.equal(sig1, sig2);
  assert.equal(sig1.length, 28); // base64 of 20-byte SHA1 digest
});

test("trafficClass separates mainland China from cn-hongkong and overseas", () => {
  assert.equal(trafficClass("cn-hangzhou"), "china");
  assert.equal(trafficClass("cn-shanghai"), "china");
  assert.equal(trafficClass("cn-beijing"), "china");
  assert.equal(trafficClass("cn-hongkong"), "international");
  assert.equal(trafficClass("ap-southeast-1"), "international");
  assert.equal(trafficClass("us-west-1"), "international");

  assert.equal(defaultTrafficLimitGb("cn-hangzhou"), 20);
  assert.equal(defaultTrafficLimitGb("cn-shanghai"), 20);
  assert.equal(defaultTrafficLimitGb("cn-hongkong"), 200);
  assert.equal(defaultTrafficLimitGb("ap-southeast-1"), 200);
});

test("parseCdtTrafficResponse aggregates domestic and overseas bytes into GB", () => {
  const GB = 1024 * 1024 * 1024;
  const parsed = parseCdtTrafficResponse({
    TrafficDetails: [
      { BusinessRegionId: "cn-shanghai", Traffic: 12.5 * GB },
      { BusinessRegionId: "cn-beijing", Traffic: 7.5 * GB },
      { BusinessRegionId: "cn-hongkong", Traffic: 45 * GB },
      { BusinessRegionId: "ap-southeast-1", Traffic: 5 * GB },
    ],
  });
  assert.equal(parsed.chinaGb, 20);
  assert.equal(parsed.internationalGb, 50);
  assert.equal(parsed.details.length, 4);
});

test("parseInstanceObject prefers EIP, falls back to PublicIpAddress, and extracts primary ENI IPv6", () => {
  const parsed = parseInstanceObject(
    {
      InstanceId: "i-hk001",
      InstanceName: "hk-edge",
      RegionId: "cn-hongkong",
      Status: "Running",
      EipAddress: { IpAddress: "47.1.2.3" },
      PublicIpAddress: { IpAddress: ["47.9.9.9"] },
      NetworkInterfaces: {
        NetworkInterface: [
          {
            Type: "Secondary",
            Ipv6Sets: { Ipv6Set: [{ Ipv6Address: "2408:4000::2" }] },
          },
          {
            Type: "Primary",
            Ipv6Sets: { Ipv6Set: [{ Ipv6Address: "2408:4000::1", Primary: true }] },
          },
        ],
      },
    },
    "cn-hongkong"
  );
  assert.equal(parsed.publicIp, "47.1.2.3");
  assert.equal(parsed.publicIpv6, "2408:4000::1");
  assert.equal(parsed.status, "Running");
});

test("AliyunClient caches CDT traffic within TTL and discovers instances across regions", async () => {
  let cdtCalls = 0;
  const GB = 1024 * 1024 * 1024;
  const fakeFetch = async (url, init) => {
    const body = new URLSearchParams(init.body);
    const action = body.get("Action");
    if (action === "ListCdtInternetTraffic") {
      cdtCalls++;
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            TrafficDetails: [{ BusinessRegionId: "cn-hongkong", Traffic: 33 * GB }],
          }),
      };
    }
    if (action === "DescribeRegions") {
      return {
        status: 200,
        text: async () =>
          JSON.stringify({
            Regions: {
              Region: [
                { RegionId: "cn-hongkong", LocalName: "香港" },
                { RegionId: "cn-shanghai", LocalName: "上海" },
              ],
            },
          }),
      };
    }
    if (action === "DescribeInstances") {
      const regionId = body.get("RegionId");
      if (regionId === "cn-hongkong") {
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              TotalCount: 1,
              Instances: {
                Instance: [
                  {
                    InstanceId: "i-hk1",
                    InstanceName: "hk-1",
                    RegionId: "cn-hongkong",
                    Status: "Running",
                    PublicIpAddress: { IpAddress: ["8.210.1.1"] },
                  },
                ],
              },
            }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({ TotalCount: 0, Instances: { Instance: [] } }),
      };
    }
    throw new Error("Unexpected action: " + action);
  };

  const client = new AliyunClient({
    fetch: fakeFetch,
    now: () => new Date("2026-06-15T10:00:00Z"),
  });

  const t1 = await client.getAccountTraffic("ak1", "sk1");
  const t2 = await client.getAccountTraffic("ak1", "sk1");
  assert.equal(cdtCalls, 1);
  assert.equal(t1.internationalGb, 33);
  assert.equal(t2.internationalGb, 33);
  assert.equal(t1.billingMonth, "2026-06");

  const discovered = await client.discoverInstances("ak1", "sk1");
  assert.equal(discovered.regionsScanned, 2);
  assert.equal(discovered.instances.length, 1);
  assert.equal(discovered.instances[0].instanceId, "i-hk1");
});

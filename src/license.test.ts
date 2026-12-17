import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "crypto";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  activateLicense,
  deactivateLicense,
  ensureLicensed,
  resolveBaseUrl,
  saveLicenseState,
  verifyLease,
  type LeasePayload,
  type LicenseOptions,
} from "./license";

const DEVICE_ID = "a".repeat(64);
const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");

function makeLease(overrides: Partial<LeasePayload> = {}): string {
  const issuedAt = Math.floor(NOW / 1000);
  const payload: LeasePayload = {
    version: 1,
    productId: "statux",
    deviceId: DEVICE_ID,
    licenseId: "license-1",
    kind: "trial",
    issuedAt,
    expiresAt: issuedAt + 7 * 24 * 60 * 60,
    entitlementExpiresAt: issuedAt + 7 * 24 * 60 * 60,
    ...overrides,
  };
  const segment = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const signature = sign(null, Buffer.from(`MSL1.${segment}`, "ascii"), privateKey).toString("base64url");
  return `MSL1.${segment}.${signature}`;
}

function tempStatePath(): string {
  return join(mkdtempSync(join(tmpdir(), "statux-license-")), "license.json");
}

interface RecordedRequest {
  url: string;
  body: Record<string, string>;
}

function mockFetch(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
  recorded: RecordedRequest[] = [],
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const req = { url: String(input), body: JSON.parse(String(init?.body ?? "{}")) };
    recorded.push(req);
    return handler(req);
  }) as typeof fetch;
}

function leaseResponse(lease: string): Response {
  return new Response(JSON.stringify({ lease, deviceToken: "t".repeat(43) }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function baseOptions(overrides: LicenseOptions = {}): LicenseOptions {
  return {
    publicKeyBase64: PUBLIC_KEY,
    officialBuild: true,
    statePath: tempStatePath(),
    deviceId: DEVICE_ID,
    deviceName: "测试设备",
    nowMs: NOW,
    ...overrides,
  };
}

describe("license gate", () => {
  test("源码/自行构建不受激活限制且不联网", async () => {
    let called = false;
    const decision = await ensureLicensed({
      officialBuild: false,
      publicKeyBase64: "",
      fetchFn: mockFetch(() => {
        called = true;
        return leaseResponse(makeLease());
      }),
    });
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe("source");
    expect(called).toBe(false);
  });

  test("官方构建缺公钥时锁定并保留激活命令提示", async () => {
    const decision = await ensureLicensed({ officialBuild: true, publicKeyBase64: "" });
    expect(decision.allowed).toBe(false);
    expect(decision.message).toContain("未配置授权公钥");
  });

  test("首次使用自动开始 7 天试用，请求体与状态落盘正确", async () => {
    const recorded: RecordedRequest[] = [];
    const options = baseOptions({
      fetchFn: mockFetch(() => leaseResponse(makeLease()), recorded),
    });
    const decision = await ensureLicensed(options);
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe("trial");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.url).toBe("https://www.imagentx.top/api/software-licenses/trial");
    expect(recorded[0]!.body).toEqual({
      productId: "statux",
      deviceId: DEVICE_ID,
      deviceName: "测试设备",
    });
    const saved = JSON.parse(readFileSync(options.statePath!, "utf-8"));
    expect(saved.deviceToken).toBe("t".repeat(43));
    expect(saved.lease).toStartWith("MSL1.");

    // 租约有效期内再次判定不联网
    const again = await ensureLicensed({
      ...options,
      fetchFn: mockFetch(() => {
        throw new Error("不应联网");
      }),
    });
    expect(again.allowed).toBe(true);
    expect(again.mode).toBe("trial");
  });

  test("验签拒绝篡改、错产品与错设备的租约", () => {
    const lease = makeLease();
    const tampered = `${lease.slice(0, -2)}aa`;
    expect(() => verifyLease(tampered, PUBLIC_KEY, DEVICE_ID, NOW)).toThrow("校验失败");
    expect(() => verifyLease(makeLease({ productId: "xnook" }), PUBLIC_KEY, DEVICE_ID, NOW)).toThrow("校验失败");
    expect(() => verifyLease(makeLease({ deviceId: "b".repeat(64) }), PUBLIC_KEY, DEVICE_ID, NOW)).toThrow(
      "校验失败",
    );
  });

  test("试用到期且服务端拒绝刷新时锁定，中文提示激活", async () => {
    const options = baseOptions({ nowMs: NOW + 8 * DAY });
    saveLicenseState(
      { version: 1, deviceId: DEVICE_ID, lease: makeLease(), deviceToken: "t".repeat(43), lastSeenAt: NOW },
      options,
    );
    const decision = await ensureLicensed({
      ...options,
      fetchFn: mockFetch(
        () =>
          new Response(JSON.stringify({ code: "expired", error: "授权已到期，请续费后重试" }), { status: 403 }),
      ),
    });
    expect(decision.allowed).toBe(false);
    expect(decision.message).toContain("已到期");
    expect(decision.message).toContain("statux license activate");
    expect(decision.message).toContain("配置保留");
  });

  test("离线宽限：租约到期后联网失败仍可用，超过宽限锁定", async () => {
    const issuedAt = Math.floor(NOW / 1000);
    const lifetime = makeLease({
      kind: "lifetime",
      expiresAt: issuedAt + 7 * 24 * 60 * 60,
      entitlementExpiresAt: null,
    });
    const offline = mockFetch(() => {
      throw new Error("offline");
    });

    const graceOptions = baseOptions({ nowMs: NOW + 8 * DAY, fetchFn: offline });
    saveLicenseState(
      { version: 1, deviceId: DEVICE_ID, lease: lifetime, deviceToken: "t".repeat(43), lastSeenAt: NOW },
      graceOptions,
    );
    const grace = await ensureLicensed(graceOptions);
    expect(grace.allowed).toBe(true);
    expect(grace.mode).toBe("grace");

    const lockedOptions = baseOptions({ nowMs: NOW + 11 * DAY, fetchFn: offline, statePath: graceOptions.statePath });
    const lockedDecision = await ensureLicensed(lockedOptions);
    expect(lockedDecision.allowed).toBe(false);
  });

  test("时钟回拨不能延长试用", async () => {
    const options = baseOptions({
      nowMs: NOW + DAY,
      fetchFn: mockFetch(() => {
        throw new Error("offline");
      }),
    });
    saveLicenseState(
      {
        version: 1,
        deviceId: DEVICE_ID,
        lease: makeLease(),
        deviceToken: "t".repeat(43),
        lastSeenAt: NOW + 8 * DAY,
      },
      options,
    );
    const decision = await ensureLicensed(options);
    expect(decision.allowed).toBe(false);
  });

  test("激活码激活成功，请求体带 code；设备上限错误中文透传", async () => {
    const recorded: RecordedRequest[] = [];
    const issuedAt = Math.floor(NOW / 1000);
    const options = baseOptions({
      fetchFn: mockFetch(
        () =>
          leaseResponse(
            makeLease({ kind: "lifetime", expiresAt: issuedAt + 7 * 24 * 60 * 60, entitlementExpiresAt: null }),
          ),
        recorded,
      ),
    });
    const decision = await activateLicense("MS-TEST-CODE-1234", options);
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe("licensed");
    expect(recorded[0]!.url).toEndWith("/api/software-licenses/activate");
    expect(recorded[0]!.body.code).toBe("MS-TEST-CODE-1234");

    const limitOptions = baseOptions({
      fetchFn: mockFetch(
        () =>
          new Response(JSON.stringify({ code: "device_limit", error: "已达到 3 台设备上限，请到网站解绑旧设备" }), {
            status: 409,
          }),
      ),
    });
    await expect(activateLicense("MS-TEST-CODE-1234", limitOptions)).rejects.toThrow("3 台设备上限");
  });

  test("解绑本机清掉租约与设备凭证，保留设备标识", async () => {
    const recorded: RecordedRequest[] = [];
    const options = baseOptions({
      fetchFn: mockFetch(() => new Response(JSON.stringify({ success: true }), { status: 200 }), recorded),
    });
    saveLicenseState(
      { version: 1, deviceId: DEVICE_ID, lease: makeLease(), deviceToken: "t".repeat(43), lastSeenAt: NOW },
      options,
    );
    const message = await deactivateLicense(options);
    expect(message).toContain("已解绑本机");
    expect(recorded[0]!.url).toEndWith("/api/software-licenses/deactivate");
    expect(recorded[0]!.body).toEqual({
      productId: "statux",
      deviceId: DEVICE_ID,
      deviceName: "测试设备",
      deviceToken: "t".repeat(43),
    });
    const saved = JSON.parse(readFileSync(options.statePath!, "utf-8"));
    expect(saved.deviceId).toBe(DEVICE_ID);
    expect(saved.lease).toBeUndefined();
    expect(saved.deviceToken).toBeUndefined();
  });

  test("base URL 可配置且强制 HTTPS（本机调试除外）", async () => {
    expect(resolveBaseUrl({ baseUrl: "https://example.com/base/" })).toBe("https://example.com/base");
    expect(resolveBaseUrl({ baseUrl: "http://127.0.0.1:3000" })).toBe("http://127.0.0.1:3000");
    expect(() => resolveBaseUrl({ baseUrl: "http://example.com" })).toThrow("HTTPS");

    const recorded: RecordedRequest[] = [];
    await ensureLicensed(
      baseOptions({
        baseUrl: "https://example.com/base/",
        fetchFn: mockFetch(() => leaseResponse(makeLease()), recorded),
      }),
    );
    expect(recorded[0]!.url).toBe("https://example.com/base/api/software-licenses/trial");
  });
});

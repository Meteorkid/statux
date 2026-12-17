import { createHash, createPublicKey, randomBytes, verify } from "crypto";
import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { homedir, hostname, platform } from "os";
import { dirname, join } from "path";
import { z } from "zod";

/**
 * 官方构建授权（7 天试用 + 激活码）。
 *
 * 源码 / 自行构建默认不注入 SOFTWARE_LICENSE_PUBLIC_KEY，因此不受激活限制；
 * 官方发布构建由 scripts/build.ts 把公钥（不是私钥）以 --define 烘焙进二进制，
 * 运行时改环境变量也无法换掉已烘焙的公钥。租约是服务端 Ed25519 签名的
 * MSL1.<base64url JSON>.<base64url signature>，客户端必须验签后才信任其中的时间。
 */

export const LICENSE_PRODUCT_ID = "statux";
export const DEFAULT_LICENSE_BASE_URL = "https://www.imagentx.top";
export const OFFLINE_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_LEASE_SECONDS = 7 * 24 * 60 * 60 + 60;
const CLOCK_SKEW_SECONDS = 5 * 60;

export type LicenseKind = "trial" | "monthly" | "annual" | "lifetime";

export interface LeasePayload {
  version: 1;
  productId: string;
  deviceId: string;
  licenseId: string;
  kind: LicenseKind;
  issuedAt: number;
  expiresAt: number;
  entitlementExpiresAt: number | null;
}

export interface LicenseState {
  version: 1;
  deviceId: string;
  lease?: string;
  deviceToken?: string;
  lastSeenAt?: number;
}

export interface LicenseDecision {
  allowed: boolean;
  /** source=源码/自行构建；trial/licensed=有效租约；grace=离线宽限；locked=已锁定 */
  mode: "source" | "trial" | "licensed" | "grace" | "locked";
  message: string;
  payload?: LeasePayload;
  /** 本地可继续使用的截止时间（毫秒），含离线宽限时为宽限截止 */
  deadlineMs?: number;
}

export interface LicenseOptions {
  publicKeyBase64?: string;
  officialBuild?: boolean;
  baseUrl?: string;
  statePath?: string;
  deviceId?: string;
  deviceName?: string;
  nowMs?: number;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  /** 交互式命令可顺带联网刷新（租约签发超过 24 小时时）；statusLine 快速路径关闭 */
  opportunisticRefresh?: boolean;
}

export class LicenseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "LicenseError";
  }

  /** 网络失败 / 服务端暂时不可用：可走离线宽限；明确的 4xx 拒绝则不走宽限 */
  get isTransient(): boolean {
    return this.code === "network" || this.code === "unavailable" || (this.status != null && this.status >= 500);
  }
}

const LeasePayloadSchema = z.object({
  version: z.literal(1),
  productId: z.string(),
  deviceId: z.string(),
  licenseId: z.string().min(1).max(200),
  kind: z.enum(["trial", "monthly", "annual", "lifetime"]),
  issuedAt: z.number().finite(),
  expiresAt: z.number().finite(),
  entitlementExpiresAt: z.number().finite().nullable(),
});

const LicenseStateSchema = z.object({
  version: z.literal(1),
  deviceId: z.string().regex(/^[a-f0-9]{64}$/),
  lease: z.string().max(16_384).optional(),
  deviceToken: z.string().min(32).max(128).optional(),
  lastSeenAt: z.number().finite().optional(),
});

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

// 必须用直接属性访问：官方构建的 --define 只替换 process.env.<NAME> 字面写法，
// 替换后运行时环境变量无法覆盖烘焙的公钥/官方标记/服务地址。
const BAKED_PUBLIC_KEY = process.env.SOFTWARE_LICENSE_PUBLIC_KEY;
const BAKED_OFFICIAL_BUILD = process.env.STATUX_OFFICIAL_BUILD;
const BAKED_BASE_URL = process.env.SOFTWARE_LICENSE_API_BASE_URL;

export function resolvePublicKey(options: LicenseOptions = {}): string | undefined {
  return options.publicKeyBase64 ?? (BAKED_PUBLIC_KEY?.trim() || undefined) ?? envValue("STATUX_LICENSE_PUBLIC_KEY");
}

export function isOfficialBuild(options: LicenseOptions = {}): boolean {
  return options.officialBuild ?? BAKED_OFFICIAL_BUILD?.trim() === "1";
}

export function resolveBaseUrl(options: LicenseOptions = {}): string {
  const raw =
    options.baseUrl ?? (BAKED_BASE_URL?.trim() || undefined) ?? envValue("STATUX_LICENSE_BASE_URL") ?? DEFAULT_LICENSE_BASE_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new LicenseError("invalid_config", "授权服务地址配置无效，请检查 SOFTWARE_LICENSE_API_BASE_URL。");
  }
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
    throw new LicenseError("invalid_config", "授权服务地址必须使用 HTTPS（本机调试可使用 http://localhost）。");
  }
  if (url.username || url.password) {
    throw new LicenseError("invalid_config", "授权服务地址不能包含用户名或密码。");
  }
  return url.toString().replace(/\/+$/, "");
}

export function defaultLicenseStatePath(): string {
  const override = envValue("STATUX_LICENSE_STATE_PATH");
  if (override) return override;
  const home = process.env.HOME || homedir();
  return join(home, ".config", "statux", "license.json");
}

function parsePublicKey(base64: string) {
  const raw = Buffer.from(base64, "base64");
  if (raw.length !== 32 || raw.every((byte) => byte === 0)) {
    throw new LicenseError("unconfigured", "此官方构建的授权公钥配置无效，请重新下载官方版本或联系支持。");
  }
  // Ed25519 SPKI 前缀 + 32 字节原始公钥
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  try {
    return createPublicKey({ key: spki, format: "der", type: "spki" });
  } catch {
    throw new LicenseError("unconfigured", "此官方构建的授权公钥配置无效，请重新下载官方版本或联系支持。");
  }
}

/** 验签并校验租约字段；任何一步失败都抛 LicenseError，不信任未验签的时间。 */
export function verifyLease(
  lease: string,
  publicKeyBase64: string,
  expectedDeviceId: string,
  nowMs: number,
): LeasePayload {
  const invalid = () => new LicenseError("invalid_lease", "授权凭证校验失败，请联网运行 `statux license refresh` 重新验证。");
  if (lease.length > 16_384) throw invalid();
  const parts = lease.split(".");
  if (parts.length !== 3 || parts[0] !== "MSL1" || !parts[1] || !parts[2]) throw invalid();
  if (!/^[A-Za-z0-9_-]+$/.test(parts[1]) || !/^[A-Za-z0-9_-]+$/.test(parts[2])) throw invalid();

  const signature = Buffer.from(parts[2], "base64url");
  if (signature.length !== 64) throw invalid();
  const key = parsePublicKey(publicKeyBase64);
  if (!verify(null, Buffer.from(`MSL1.${parts[1]}`, "ascii"), key, signature)) throw invalid();

  let payload: LeasePayload;
  try {
    payload = LeasePayloadSchema.parse(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8")));
  } catch {
    throw invalid();
  }

  const nowSec = Math.floor(nowMs / 1000);
  if (
    payload.productId !== LICENSE_PRODUCT_ID ||
    payload.deviceId !== expectedDeviceId ||
    payload.issuedAt <= 0 ||
    payload.expiresAt <= payload.issuedAt ||
    payload.expiresAt - payload.issuedAt > MAX_LEASE_SECONDS ||
    payload.issuedAt > nowSec + CLOCK_SKEW_SECONDS
  ) {
    throw invalid();
  }
  if (payload.kind === "lifetime") {
    if (payload.entitlementExpiresAt !== null) throw invalid();
  } else {
    const end = payload.entitlementExpiresAt;
    if (end == null || end <= payload.issuedAt || payload.expiresAt > end) throw invalid();
    if (payload.kind === "trial" && end - payload.issuedAt > MAX_LEASE_SECONDS) throw invalid();
  }
  return payload;
}

export function leaseDeadlineMs(payload: LeasePayload): number {
  return Math.min(payload.expiresAt, payload.entitlementExpiresAt ?? payload.expiresAt) * 1000;
}

/** 离线宽限截止：租约到期后 3 天，但永不超过试用/订阅本身的到期时间。 */
export function graceDeadlineMs(payload: LeasePayload): number {
  const entitlementMs = payload.entitlementExpiresAt == null ? Infinity : payload.entitlementExpiresAt * 1000;
  return Math.min(entitlementMs, payload.expiresAt * 1000 + OFFLINE_GRACE_MS);
}

function deriveDeviceId(): string {
  const override = envValue("STATUX_DEVICE_ID");
  if (override && /^[a-f0-9]{64}$/.test(override)) return override;

  let machineId: string | undefined;
  if (platform() === "darwin") {
    try {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf-8",
        timeout: 2000,
      });
      machineId = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/)?.[1];
    } catch {
      // 取不到硬件标识时退回持久化随机标识
    }
  } else {
    for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        if (existsSync(path)) {
          machineId = readFileSync(path, "utf-8").trim() || undefined;
          if (machineId) break;
        }
      } catch {
        // 继续尝试下一个来源
      }
    }
  }
  if (machineId) {
    // 只上传哈希，不上传原始硬件标识
    return createHash("sha256").update(`statux:${machineId}`).digest("hex");
  }
  return randomBytes(32).toString("hex");
}

export function loadLicenseState(options: LicenseOptions = {}): LicenseState {
  const statePath = options.statePath ?? defaultLicenseStatePath();
  try {
    if (existsSync(statePath)) {
      const parsed = LicenseStateSchema.parse(JSON.parse(readFileSync(statePath, "utf-8")));
      return options.deviceId ? { ...parsed, deviceId: options.deviceId } : parsed;
    }
  } catch {
    // 状态文件损坏时不删除用户配置，重新生成设备标识并走试用/激活流程
  }
  return { version: 1, deviceId: options.deviceId ?? deriveDeviceId() };
}

export function saveLicenseState(state: LicenseState, options: LicenseOptions = {}): void {
  const statePath = options.statePath ?? defaultLicenseStatePath();
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp-${process.pid}`;
  writeFileSync(tmpPath, JSON.stringify(state, null, 2), { encoding: "utf-8", mode: 0o600 });
  renameSync(tmpPath, statePath);
  try {
    chmodSync(statePath, 0o600);
  } catch {
    // 权限收紧失败不阻断授权流程
  }
}

function deviceName(options: LicenseOptions): string {
  const name = (options.deviceName ?? envValue("STATUX_DEVICE_NAME") ?? hostname() ?? "").trim();
  return (name || "Statux 设备").slice(0, 100);
}

interface LeaseResponse {
  lease: string;
  deviceToken: string;
}

async function postLicense(
  action: "trial" | "activate" | "refresh" | "deactivate",
  body: Record<string, string>,
  options: LicenseOptions,
): Promise<unknown> {
  const fetchFn = options.fetchFn ?? fetch;
  const url = `${resolveBaseUrl(options)}/api/software-licenses/${action}`;
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
    });
  } catch {
    throw new LicenseError("network", "暂时无法连接授权服务，请检查网络后重试。");
  }
  const text = await response.text().catch(() => "");
  if (text.length > 65_536) {
    throw new LicenseError("invalid_lease", "授权服务返回异常，请稍后重试。", response.status);
  }
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const failure = (data ?? {}) as { code?: unknown; error?: unknown; message?: unknown };
    const message =
      typeof failure.message === "string"
        ? failure.message
        : typeof failure.error === "string"
          ? failure.error
          : "授权服务暂时不可用，请稍后重试。";
    throw new LicenseError(
      typeof failure.code === "string" ? failure.code : "request_failed",
      message.slice(0, 300),
      response.status,
    );
  }
  return data;
}

async function requestLease(
  action: "trial" | "activate" | "refresh",
  state: LicenseState,
  extra: Record<string, string>,
  options: LicenseOptions,
): Promise<LeaseResponse> {
  const data = (await postLicense(
    action,
    {
      productId: LICENSE_PRODUCT_ID,
      deviceId: state.deviceId,
      deviceName: deviceName(options),
      ...extra,
    },
    options,
  )) as Partial<LeaseResponse> | null;
  if (
    !data ||
    typeof data.lease !== "string" ||
    typeof data.deviceToken !== "string" ||
    data.deviceToken.length < 32 ||
    data.deviceToken.length > 128
  ) {
    throw new LicenseError("invalid_lease", "授权服务返回的凭证不完整，请稍后重试。");
  }
  return { lease: data.lease, deviceToken: data.deviceToken };
}

function effectiveNow(state: LicenseState, options: LicenseOptions): number {
  // 单调时间守卫：系统时钟被调回时不延长试用/租约
  return Math.max(options.nowMs ?? Date.now(), state.lastSeenAt ?? 0);
}

function persistLease(
  state: LicenseState,
  response: LeaseResponse,
  publicKey: string,
  options: LicenseOptions,
): { state: LicenseState; payload: LeasePayload } {
  const now = effectiveNow(state, options);
  const payload = verifyLease(response.lease, publicKey, state.deviceId, now);
  const next: LicenseState = {
    version: 1,
    deviceId: state.deviceId,
    lease: response.lease,
    deviceToken: response.deviceToken,
    lastSeenAt: Math.max(now, state.lastSeenAt ?? 0),
  };
  saveLicenseState(next, options);
  return { state: next, payload };
}

function decisionForPayload(payload: LeasePayload): LicenseDecision {
  const deadlineMs = leaseDeadlineMs(payload);
  const kindText = payload.kind === "trial" ? "试用" : "授权";
  return {
    allowed: true,
    mode: payload.kind === "trial" ? "trial" : "licensed",
    message: `${kindText}有效，离线可用至 ${new Date(deadlineMs).toLocaleString("zh-CN")}。`,
    payload,
    deadlineMs,
  };
}

function locked(message: string, payload?: LeasePayload): LicenseDecision {
  return { allowed: false, mode: "locked", message, payload };
}

const ACTIVATE_HINT = "运行 `statux license activate` 输入激活码（每份授权最多 3 台设备，可解绑旧设备）。";

/**
 * 付费功能入口的授权判定。源码/自行构建直接放行；官方构建先用本地签名租约，
 * 租约到期后联网刷新，刷新因网络失败时进入离线宽限，明确被服务端拒绝则锁定。
 * 锁定只停付费功能，不删除 ~/.config/statux/settings.json 等用户配置。
 */
export async function ensureLicensed(options: LicenseOptions = {}): Promise<LicenseDecision> {
  const publicKey = resolvePublicKey(options);
  if (!publicKey) {
    if (isOfficialBuild(options)) {
      return locked("此官方构建未配置授权公钥，付费功能已锁定。请重新下载官方版本或联系支持；配置与激活命令保留。");
    }
    return { allowed: true, mode: "source", message: "源码 / 自行构建版，不受激活限制。" };
  }

  let state: LicenseState;
  try {
    parsePublicKey(publicKey);
    resolveBaseUrl(options);
    state = loadLicenseState(options);
  } catch (err) {
    return locked(err instanceof LicenseError ? err.message : "授权状态读取失败，付费功能已锁定。");
  }
  const now = effectiveNow(state, options);

  let payload: LeasePayload | undefined;
  if (state.lease) {
    try {
      payload = verifyLease(state.lease, publicKey, state.deviceId, now);
    } catch {
      payload = undefined;
    }
  }

  if (payload && now < leaseDeadlineMs(payload)) {
    const stale = now - payload.issuedAt * 1000 > 24 * 60 * 60 * 1000;
    if (options.opportunisticRefresh && stale && state.deviceToken) {
      try {
        const refreshed = await requestLease("refresh", state, { deviceToken: state.deviceToken }, options);
        const saved = persistLease(state, refreshed, publicKey, options);
        if (now >= leaseDeadlineMs(saved.payload)) {
          return locked(`试用或授权已到期，付费功能已锁定，配置保留。${ACTIVATE_HINT}`, saved.payload);
        }
        return decisionForPayload(saved.payload);
      } catch (err) {
        if (err instanceof LicenseError && !err.isTransient) {
          return locked(`${err.message} 付费功能已锁定，配置保留。${ACTIVATE_HINT}`, payload);
        }
        // 网络失败时继续使用未到期的本地租约
      }
    }
    if (now - (state.lastSeenAt ?? 0) > 60 * 60 * 1000) {
      try {
        saveLicenseState({ ...state, lastSeenAt: now }, options);
      } catch {
        // 时间守卫落盘失败不阻断本次使用
      }
    }
    return decisionForPayload(payload);
  }

  // 无有效租约：有设备凭证先刷新，没有则开始/恢复服务端登记的 7 天试用
  try {
    if (state.deviceToken) {
      const refreshed = await requestLease("refresh", state, { deviceToken: state.deviceToken }, options);
      const saved = persistLease(state, refreshed, publicKey, options);
      if (now >= leaseDeadlineMs(saved.payload)) {
        return locked(`试用或授权已到期，付费功能已锁定，配置保留。${ACTIVATE_HINT}`, saved.payload);
      }
      return decisionForPayload(saved.payload);
    }
    const trial = await requestLease("trial", state, {}, options);
    const saved = persistLease(state, trial, publicKey, options);
    if (now >= leaseDeadlineMs(saved.payload)) {
      return locked(`7 天试用已到期，付费功能已锁定，配置保留。${ACTIVATE_HINT}`, saved.payload);
    }
    return decisionForPayload(saved.payload);
  } catch (err) {
    const error = err instanceof LicenseError ? err : new LicenseError("network", "暂时无法连接授权服务，请检查网络后重试。");
    if (payload && error.isTransient && now < graceDeadlineMs(payload)) {
      const graceMs = graceDeadlineMs(payload);
      return {
        allowed: true,
        mode: "grace",
        message: `暂时无法连接授权服务，离线宽限可用至 ${new Date(graceMs).toLocaleString("zh-CN")}，请尽快联网刷新。`,
        payload,
        deadlineMs: graceMs,
      };
    }
    if (!state.deviceToken && error.isTransient) {
      return locked("首次使用需联网开始 7 天试用；也可运行 `statux license activate` 输入激活码。配置保留。");
    }
    return locked(`${error.message} 付费功能已锁定，配置保留。${ACTIVATE_HINT}`, payload);
  }
}

/** 本地授权状态（不联网），供 `statux license status` / doctor 展示。 */
export function localLicenseStatus(options: LicenseOptions = {}): LicenseDecision {
  const publicKey = resolvePublicKey(options);
  if (!publicKey) {
    if (isOfficialBuild(options)) {
      return locked("此官方构建未配置授权公钥，请重新下载官方版本或联系支持。");
    }
    return { allowed: true, mode: "source", message: "源码 / 自行构建版，不受激活限制。" };
  }
  const state = loadLicenseState(options);
  const now = effectiveNow(state, options);
  if (!state.lease) {
    return locked("尚未开始试用或激活。运行任意付费功能将自动开始 7 天试用，或运行 `statux license activate` 输入激活码。");
  }
  try {
    const payload = verifyLease(state.lease, publicKey, state.deviceId, now);
    if (now < leaseDeadlineMs(payload)) return decisionForPayload(payload);
    if (now < graceDeadlineMs(payload)) {
      return {
        allowed: true,
        mode: "grace",
        message: `离线租约已到期，宽限可用至 ${new Date(graceDeadlineMs(payload)).toLocaleString("zh-CN")}，请联网运行 \`statux license refresh\`。`,
        payload,
        deadlineMs: graceDeadlineMs(payload),
      };
    }
    return locked(`试用或授权已到期。${ACTIVATE_HINT}`, payload);
  } catch (err) {
    return locked(err instanceof LicenseError ? err.message : "授权凭证校验失败，请联网重新验证。");
  }
}

function requireOfficial(options: LicenseOptions): string {
  const publicKey = resolvePublicKey(options);
  if (!publicKey) {
    throw new LicenseError(
      "source_build",
      isOfficialBuild(options)
        ? "此官方构建未配置授权公钥，请重新下载官方版本或联系支持。"
        : "源码 / 自行构建版不受激活限制，无需试用或激活。",
    );
  }
  parsePublicKey(publicKey);
  resolveBaseUrl(options);
  return publicKey;
}

export async function startTrial(options: LicenseOptions = {}): Promise<LicenseDecision> {
  const publicKey = requireOfficial(options);
  const state = loadLicenseState(options);
  const now = effectiveNow(state, options);
  if (state.lease) {
    try {
      const payload = verifyLease(state.lease, publicKey, state.deviceId, now);
      if (payload.kind !== "trial" && now < leaseDeadlineMs(payload)) return decisionForPayload(payload);
    } catch {
      // 凭证无效时重新走试用登记
    }
  }
  const response = await requestLease("trial", state, {}, options);
  const saved = persistLease(state, response, publicKey, options);
  if (now >= leaseDeadlineMs(saved.payload)) {
    return locked(`7 天试用已到期。${ACTIVATE_HINT}`, saved.payload);
  }
  return decisionForPayload(saved.payload);
}

export async function activateLicense(code: string, options: LicenseOptions = {}): Promise<LicenseDecision> {
  const trimmed = code.trim();
  if (trimmed.length < 10 || trimmed.length > 200) {
    throw new LicenseError("invalid_code", "激活码格式不正确，请检查后重新输入。");
  }
  const publicKey = requireOfficial(options);
  const state = loadLicenseState(options);
  const response = await requestLease("activate", state, { code: trimmed }, options);
  const saved = persistLease(state, response, publicKey, options);
  if (saved.payload.kind === "trial") {
    throw new LicenseError("invalid_lease", "授权服务返回的凭证类型异常，请联系支持。");
  }
  if (effectiveNow(state, options) >= leaseDeadlineMs(saved.payload)) {
    return locked(`授权已到期。${ACTIVATE_HINT}`, saved.payload);
  }
  return decisionForPayload(saved.payload);
}

export async function refreshLicense(options: LicenseOptions = {}): Promise<LicenseDecision> {
  const publicKey = requireOfficial(options);
  const state = loadLicenseState(options);
  if (!state.deviceToken) {
    throw new LicenseError("no_device_token", "本机尚无设备凭证，请先开始试用或输入激活码。");
  }
  const response = await requestLease("refresh", state, { deviceToken: state.deviceToken }, options);
  const saved = persistLease(state, response, publicKey, options);
  const now = effectiveNow(state, options);
  if (now >= leaseDeadlineMs(saved.payload)) {
    return locked(`试用或授权已到期。${ACTIVATE_HINT}`, saved.payload);
  }
  return decisionForPayload(saved.payload);
}

/** 解绑本机：服务端成功（或本机已被解绑）后清掉本地租约与设备凭证，保留设备标识与用户配置。 */
export async function deactivateLicense(options: LicenseOptions = {}): Promise<string> {
  requireOfficial(options);
  const state = loadLicenseState(options);
  if (!state.deviceToken) {
    return "本机尚未激活或已解绑，无需重复解绑。用户配置保留。";
  }
  try {
    await postLicense(
      "deactivate",
      {
        productId: LICENSE_PRODUCT_ID,
        deviceId: state.deviceId,
        deviceName: deviceName(options),
        deviceToken: state.deviceToken,
      },
      options,
    );
  } catch (err) {
    if (!(err instanceof LicenseError) || err.code !== "device_revoked") throw err;
    // 服务端已无此设备绑定，本地一并清理
  }
  saveLicenseState(
    { version: 1, deviceId: state.deviceId, lastSeenAt: Math.max(effectiveNow(state, options), state.lastSeenAt ?? 0) },
    options,
  );
  return "已解绑本机，可在其他设备上激活（每份授权最多 3 台）。用户配置保留。";
}

export function formatLicenseStatus(decision: LicenseDecision, options: LicenseOptions = {}): string {
  const lines = [`授权状态：${decision.message}`];
  if (decision.payload) {
    const kindText = { trial: "7 天试用", monthly: "月度授权", annual: "年度授权", lifetime: "永久授权" }[
      decision.payload.kind
    ];
    lines.push(`类型：${kindText}`);
    if (decision.payload.entitlementExpiresAt != null) {
      lines.push(`使用权到期：${new Date(decision.payload.entitlementExpiresAt * 1000).toLocaleString("zh-CN")}`);
    } else if (decision.payload.kind === "lifetime") {
      lines.push("使用权到期：永久（仍需定期联网刷新离线租约）");
    }
  }
  if (resolvePublicKey(options) || isOfficialBuild(options)) {
    lines.push("命令：statux license activate | statux license refresh | statux license deactivate");
  }
  return lines.join("\n");
}

#!/usr/bin/env bun
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";

const TARGETS = [
  { name: "statux-darwin-arm64", target: "bun-darwin-arm64" },
  { name: "statux-darwin-x64", target: "bun-darwin-x64" },
  { name: "statux-linux-x64", target: "bun-linux-x64" },
  { name: "statux-linux-arm64", target: "bun-linux-arm64" },
  { name: "statux-windows-x64", target: "bun-windows-x64" },
] as const;

const rootDir = join(import.meta.dir, "..");
const distDir = join(rootDir, "dist");

/**
 * 官方构建注入授权公钥（Ed25519 原始公钥的 Base64，不是私钥/密钥）：
 *   STATUX_OFFICIAL_BUILD=1 SOFTWARE_LICENSE_PUBLIC_KEY=<base64> bun run build
 * 未注入时为源码自行构建，不受激活限制。官方构建缺公钥直接失败，
 * 避免发出“以为已授权、实际未启用”的发布包。
 */
function licenseDefineArgs(): string[] {
  const publicKey = process.env.SOFTWARE_LICENSE_PUBLIC_KEY?.trim();
  const official = process.env.STATUX_OFFICIAL_BUILD === "1" || Boolean(publicKey);
  if (!official) {
    console.log("Note: 未注入 SOFTWARE_LICENSE_PUBLIC_KEY，本次为自行构建版，不受激活限制。\n");
    return [];
  }
  if (!publicKey) {
    console.error("官方构建必须设置 SOFTWARE_LICENSE_PUBLIC_KEY（32 字节 Ed25519 公钥的 Base64）。");
    process.exit(1);
  }
  const raw = Buffer.from(publicKey, "base64");
  if (raw.length !== 32 || raw.every((byte) => byte === 0)) {
    console.error("SOFTWARE_LICENSE_PUBLIC_KEY 必须是 32 字节 Ed25519 公钥的 Base64。");
    process.exit(1);
  }
  const args = [
    "--define",
    `process.env.SOFTWARE_LICENSE_PUBLIC_KEY=${JSON.stringify(publicKey)}`,
    "--define",
    `process.env.STATUX_OFFICIAL_BUILD=${JSON.stringify("1")}`,
  ];
  const baseUrl = process.env.SOFTWARE_LICENSE_API_BASE_URL?.trim();
  if (baseUrl) {
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      console.error("SOFTWARE_LICENSE_API_BASE_URL 不是有效 URL。");
      process.exit(1);
    }
    if (url.protocol !== "https:") {
      console.error("SOFTWARE_LICENSE_API_BASE_URL 必须使用 HTTPS。");
      process.exit(1);
    }
    args.push("--define", `process.env.SOFTWARE_LICENSE_API_BASE_URL=${JSON.stringify(baseUrl)}`);
  }
  console.log("官方构建：已注入授权公钥，启用 7 天试用与激活码。\n");
  return args;
}

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const defineArgs = licenseDefineArgs();
const singleTarget = argValue("--target");
const singleOutfile = argValue("--outfile");

if (process.argv.includes("--local")) {
  mkdirSync(distDir, { recursive: true });
  const proc = Bun.spawnSync(
    ["bun", "build", "--compile", ...defineArgs, "--outfile", join(distDir, "statux"), "src/cli.ts"],
    { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
  );
  process.exit(proc.exitCode ?? 1);
}

if (singleTarget || singleOutfile) {
  if (!singleTarget || !singleOutfile) {
    console.error("用法：bun scripts/build.ts --target <bun-target> --outfile <path>");
    process.exit(1);
  }
  const proc = Bun.spawnSync(
    ["bun", "build", "--compile", "--target", singleTarget, ...defineArgs, "--outfile", singleOutfile, "src/cli.ts"],
    { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
  );
  process.exit(proc.exitCode ?? 1);
}

// 清理 dist
if (existsSync(distDir)) {
  rmSync(distDir, { recursive: true });
}
mkdirSync(distDir, { recursive: true });

console.log("Building statux for all platforms...\n");

let successCount = 0;
let failCount = 0;

for (const t of TARGETS) {
  const outPath = join(distDir, t.name);
  console.log(`  Building ${t.name}...`);

  const proc = Bun.spawnSync(
    ["bun", "build", "--compile", "--target", t.target, ...defineArgs, "--outfile", outPath, "src/cli.ts"],
    { cwd: rootDir, stdout: "inherit", stderr: "inherit" },
  );

  if (proc.exitCode !== 0) {
    console.warn(`  ⚠ ${t.name} (target not available, skipping)`);
    failCount++;
  } else {
    console.log(`  ✓ ${t.name}`);
    successCount++;
  }
}

if (successCount === 0) {
  console.error("\nNo builds succeeded!");
  process.exit(1);
}

console.log(`\n${successCount}/${TARGETS.length} builds complete (${failCount} skipped)`);
if (failCount > 0) {
  console.log("Note: Skipped targets need CI for cross-platform builds");
}

console.log("\nAll builds complete! Binaries in dist/");

import { describe, expect, test } from "bun:test";
import { parseCliCommand } from "./args";

describe("parseCliCommand", () => {
  test("parses doctor command", () => {
    expect(parseCliCommand(["bun", "src/cli.ts", "doctor"])).toEqual({ type: "doctor" });
    expect(parseCliCommand(["bun", "src/cli.ts", "--doctor"])).toEqual({ type: "doctor" });
  });

  test("parses license commands", () => {
    expect(parseCliCommand(["bun", "src/cli.ts", "license"])).toEqual({ type: "license", action: "status" });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "status"])).toEqual({
      type: "license",
      action: "status",
    });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "trial"])).toEqual({ type: "license", action: "trial" });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "activate"])).toEqual({
      type: "license",
      action: "activate",
      code: undefined,
    });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "activate", "MS-CODE"])).toEqual({
      type: "license",
      action: "activate",
      code: "MS-CODE",
    });
    expect(parseCliCommand(["bun", "src/cli.ts", "activate", "MS-CODE"])).toEqual({
      type: "license",
      action: "activate",
      code: "MS-CODE",
    });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "refresh"])).toEqual({
      type: "license",
      action: "refresh",
    });
    expect(parseCliCommand(["bun", "src/cli.ts", "license", "deactivate"])).toEqual({
      type: "license",
      action: "deactivate",
    });
  });
});

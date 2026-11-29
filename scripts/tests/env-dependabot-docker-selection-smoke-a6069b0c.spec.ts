import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const smoke = path.join(repoRoot, "scripts/tests/dependabot-docker-selection-smoke.mjs");

function fakeCli(mode: "valid" | "wrong" | "update-fails" | "replay-fails") {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dependabot-smoke-fake-"));
    const executable = path.join(directory, "dependabot");
    const source = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("dependabot version v1.97.0"); process.exit(0); }
const command = args[0];
if (command === "update" && ${JSON.stringify(mode)} === "update-fails") process.exit(23);
const cache = args[args.indexOf("--cache") + 1];
if (command === "test") {
  if (${JSON.stringify(mode)} === "replay-fails") process.exit(24);
  const manifest = fs.readFileSync(args[args.indexOf("-f") + 1], "utf8");
  if (!fs.existsSync(cache + "/recorded") || manifest.includes("content: >")) process.exit(25);
  process.exit(0);
}
const input = fs.readFileSync(args[args.indexOf("-f") + 1], "utf8");
const output = args[args.indexOf("-o") + 1];
const exact = input.includes("dependency-name: playwright");
const broad = input.includes('dependency-name: "*"');
let names = broad ? [] : exact ? ["node"] : ["node", "playwright"];
if (${JSON.stringify(mode)} === "wrong" && exact) names = ["playwright"];
const events = names.map(name => ({ type: "create_pull_request", expect: { data: {
  dependencies: [{ name }],
  "updated-dependency-files": [{ name: "Dockerfile", operation: "update", content:
    name === "node"
      ? "# Pinned, deliberately old tags give the official Dependabot smoke test one\\n# Playwright candidate and one unrelated Docker candidate.\\nFROM mcr.microsoft.com/playwright:v1.64.1-jammy AS playwright\\nFROM node:26.13.1-bookworm-slim\\n"
      : "# Pinned, deliberately old tags give the official Dependabot smoke test one\\n# Playwright candidate and one unrelated Docker candidate.\\nFROM mcr.microsoft.com/playwright:v1.65.1-jammy AS playwright\\nFROM node:22.20.0-bookworm-slim\\n"
  }]
}}}));
fs.writeFileSync(output, JSON.stringify({ input: { job: { "ignore-conditions": [] } }, output: events }));
fs.mkdirSync(cache, { recursive: true });
fs.writeFileSync(cache + "/recorded", "same synthetic responses");
`;
    fs.writeFileSync(executable, source, { mode: 0o755 });
    return executable;
}

function run(mode: Parameters<typeof fakeCli>[0]) {
    return spawnSync(process.execPath, [smoke], {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, DEPENDABOT_CLI: fakeCli(mode) },
    });
}

describe("Dependabot Docker selection smoke boundary", () => {
    test("accepts equivalent proposals only after official replay", () => {
        const result = run("valid");
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("exact: official update --local completed");
        expect(result.stdout).toContain("exact: official test --local replay completed");
        expect(result.stdout).toContain('exact: verified proposal intents=["node"]');
    });

    test.each([
        ["wrong proposal", "wrong", "expected node, received playwright"],
        ["failed official update", "update-fails", "Command failed"],
        ["failed official replay", "replay-fails", "Command failed"],
    ] as const)("rejects a %s", (_label, mode, error) => {
        const result = run(mode);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(error);
        expect(result.stdout).not.toContain("exact: verified proposal intents");
        if (mode === "update-fails") expect(result.stdout).not.toContain("official test --local replay completed");
        if (mode === "replay-fails") expect(result.stdout).not.toContain("official test --local replay completed");
    });
});

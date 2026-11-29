import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const smoke = path.join(repoRoot, "scripts/tests/dependabot-docker-selection-smoke.mjs");

function fakeCli(
    mode:
        | "valid"
        | "wrong"
        | "missing-node-image"
        | "missing-playwright-image"
        | "unstable-replay-source"
        | "update-fails"
        | "replay-fails",
) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "dependabot-smoke-fake-"));
    const executable = path.join(directory, "dependabot");
    const source = `#!/usr/bin/env node
const fs = require("node:fs");
const { parse } = require(${JSON.stringify(path.join(repoRoot, "node_modules/yaml"))});
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("dependabot version v1.97.0"); process.exit(0); }
const command = args[0];
if (command === "update" && ${JSON.stringify(mode)} === "update-fails") process.exit(23);
const cache = args[args.indexOf("--cache") + 1];
if (command === "test") {
  if (${JSON.stringify(mode)} === "replay-fails") process.exit(24);
  const manifest = fs.readFileSync(args[args.indexOf("-f") + 1], "utf8");
  const lookupResponse = cache + "/lookup-response.json";
  if (manifest.includes("content: >")) process.exit(25);
  const expected = parse(manifest).output.filter(event => event.type === "create_pull_request");
  const actual = fs.existsSync(lookupResponse)
    ? JSON.parse(fs.readFileSync(lookupResponse, "utf8"))
    : structuredClone(expected);
  const nodeProposal = actual.find(event => event.expect.data.dependencies[0].name === "node");
  if (!fs.existsSync(lookupResponse) && nodeProposal) {
    nodeProposal.expect.data["pr-title"] = nodeProposal.expect.data["pr-title"].replace("bump", "Bump");
    nodeProposal.expect.data["commit-message"] = "Bump node\\n\\nBumps node.";
    nodeProposal.expect.data["updated-dependency-files"][0].content =
      nodeProposal.expect.data["updated-dependency-files"][0].content.replace(/\\n/g, "\\n\\n");
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const semantic = events => events.map(event => {
      const copy = structuredClone(event);
      delete copy.expect.data["pr-title"];
      delete copy.expect.data["pr-body"];
      delete copy.expect.data["commit-message"];
      for (const file of copy.expect.data["updated-dependency-files"]) {
        file.content = file.content.split("\\n").map(line => line.trim()).filter(Boolean).join("\\n");
      }
      return copy;
    });
    if (JSON.stringify(semantic(actual)) !== JSON.stringify(semantic(expected))) process.exit(27);
    console.error("replay source produced the equivalent incidental proposal mismatch");
    process.exit(26);
  }
  console.log("replay proposal source matched recorded proposal through shared cache");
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
  "pr-title": name === "node" ? "bump node" : "bump playwright",
  "pr-body": name === "node" ? "Bumps node." : "Bumps playwright.",
  "commit-message": name === "node" ? "bump node\\n\\nBumps node." : "bump playwright\\n\\nBumps playwright.",
  "updated-dependency-files": [{ name: "Dockerfile", operation: "update", content:
    name === "node"
      ? ${JSON.stringify(mode)} === "missing-node-image"
        ? "# Node intent with its target stage missing\\nFROM mcr.microsoft.com/playwright:v1.64.1-jammy AS playwright\\n"
        : ${JSON.stringify(mode)} === "missing-playwright-image"
        ? "# Node intent with its governed Playwright stage missing\\nFROM node:26.13.1-bookworm-slim\\n"
        : "# Pinned, deliberately old tags give the official Dependabot smoke test one\\n# Playwright candidate and one unrelated Docker candidate.\\nFROM mcr.microsoft.com/playwright:v1.64.1-jammy AS playwright\\nFROM node:26.13.1-bookworm-slim\\n"
      : "# Pinned, deliberately old tags give the official Dependabot smoke test one\\n# Playwright candidate and one unrelated Docker candidate.\\nFROM mcr.microsoft.com/playwright:v1.65.1-jammy AS playwright\\nFROM node:22.20.0-bookworm-slim\\n"
  }]
}}}));
fs.writeFileSync(output, JSON.stringify({ input: { job: { "ignore-conditions": [] } }, output: events }));
fs.mkdirSync(cache, { recursive: true });
if (${JSON.stringify(mode)} !== "unstable-replay-source") {
  fs.writeFileSync(cache + "/lookup-response.json", JSON.stringify(events));
}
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
        expect(result.stdout).toContain("replay proposal source matched recorded proposal through shared cache");
    });

    test("rejects the equivalent incidental mismatch when the replay lookup is not stabilized", () => {
        const result = run("unstable-replay-source");
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("replay source produced the equivalent incidental proposal mismatch");
        expect(result.stdout).toContain("exact: official update --local completed");
        expect(result.stdout).not.toContain("exact: official test --local replay completed");
        expect(result.stdout).not.toContain("exact: verified proposal intents");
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

    test.each([
        ["target Node", "missing-node-image", "node proposal is missing the Node image"],
        ["governed Playwright", "missing-playwright-image", "node proposal is missing the Playwright image"],
    ] as const)("rejects a Node intent missing its %s stage", (_label, mode, error) => {
        const result = run(mode);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain(error);
        expect(result.stdout).toContain("exact: official update --local completed");
        expect(result.stdout).not.toContain("exact: official test --local replay completed");
        expect(result.stdout).not.toContain("exact: verified proposal intents");
    });
});

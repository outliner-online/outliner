// Read-only provenance for public Ubuntu declarations on the actual hosted runner.
// This observation does not authorize a new mirror or imply native availability.
const fs = require("node:fs");
const crypto = require("node:crypto");
const publicHosts = new Set(["archive.ubuntu.com", "security.ubuntu.com", "azure.archive.ubuntu.com"]);
const mirrorFile = "/etc/apt/apt-mirrors.txt";
const sourceFile = "/etc/apt/sources.list.d/ubuntu.sources";
const keyring = "/usr/share/keyrings/ubuntu-archive-keyring.gpg";
function publicUbuntuUri(value) {
    try {
        const uri = new URL(value);
        const host = publicHosts.has(uri.hostname)
            || /^[a-z]{2}-[a-z]+-[1-9]\.ec2\.archive\.ubuntu\.com$/.test(uri.hostname);
        if (
            !host || !["http:", "https:"].includes(uri.protocol) || uri.username || uri.password
            || uri.port || uri.search || uri.hash || !/^\/ubuntu\/?$/.test(uri.pathname)
        ) return null;
        return value;
    } catch {
        return null;
    }
}
function sourceDeclarations(text) {
    const observed = [];
    let withheld = 0;
    for (const [index, paragraph] of text.trim().split(/\n\s*\n/).entries()) {
        const lines = paragraph.split("\n").filter(line => line.trim() && !line.startsWith("#"));
        if (!lines.length) continue;
        const fields = {};
        let safe = true;
        for (const line of lines) {
            const match = line.match(/^([A-Za-z-]+):[ \t]*(.*)$/);
            if (!match || Object.hasOwn(fields, match[1])) {
                safe = false;
                break;
            }
            fields[match[1]] = match[2];
        }
        const allowed = ["Types", "URIs", "Suites", "Components", "Signed-By", "Enabled"];
        if (Object.keys(fields).some(field => !allowed.includes(field))) safe = false;
        if (fields.Types !== "deb" || fields["Signed-By"] !== keyring) safe = false;
        if (fields.Enabled && !["yes", "no"].includes(fields.Enabled)) safe = false;
        const uris = (fields.URIs || "").split(/\s+/);
        if (!uris.length || uris.some(uri => uri !== "mirror+file:" + mirrorFile && !publicUbuntuUri(uri))) {
            safe = false;
        }
        const suites = (fields.Suites || "").split(/\s+/);
        if (suites.some(suite => !/^(?:noble|resolute)(?:-updates|-backports|-security)?$/.test(suite))) safe = false;
        const components = (fields.Components || "").split(/\s+/);
        if (components.some(component => !["main", "universe", "restricted", "multiverse"].includes(component))) {
            safe = false;
        }
        if (!safe) {
            withheld++;
            continue;
        }
        observed.push({
            paragraph: index + 1,
            types: fields.Types,
            uris,
            suites,
            components,
            signedBy: fields["Signed-By"],
            enabled: fields.Enabled || "default",
        });
    }
    return { observed, withheld };
}
function rankedMirrors(text) {
    const observed = [];
    let withheld = 0;
    for (const [index, line] of text.split("\n").entries()) {
        if (!line.trim() || line.trimStart().startsWith("#")) continue;
        const [uri, ...metadata] = line.trim().split(/\s+/);
        if (!publicUbuntuUri(uri) || metadata.length !== 1 || !/^priority:[0-9]+$/.test(metadata[0])) {
            withheld++;
            continue;
        }
        observed.push({ line: index + 1, uri, priority: metadata[0].slice("priority:".length) });
    }
    return { observed, withheld };
}
function fileObservation(file, project) {
    try {
        const bytes = fs.readFileSync(file);
        return {
            path: file,
            sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
            ...project(bytes.toString("utf8")),
        };
    } catch {
        return { path: file, available: false };
    }
}
function main() {
    const runner = {};
    for (
        const name of ["ImageOS", "ImageVersion", "RUNNER_OS", "RUNNER_ARCH", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT",
            "GITHUB_SHA"]
    ) {
        const value = process.env[name];
        if (value && /^[A-Za-z0-9_.-]{1,128}$/.test(value)) runner[name] = value;
    }
    console.log(
        JSON.stringify({
            schema: 1,
            observedAt: new Date().toISOString(),
            runner,
            interpretation: "current configuration only; authentication and availability are not proven",
            sources: fileObservation(sourceFile, sourceDeclarations),
            mirrors: fileObservation(mirrorFile, rankedMirrors),
            keyring: fileObservation(keyring, () => ({})),
        }, null, 2),
    );
}
if (require.main === module) main();
module.exports = { publicUbuntuUri, sourceDeclarations, rankedMirrors };

// Fixture-only replay of bytes authenticated by native APT during warm-up.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const { execFileSync } = require("node:child_process");
const directory = "/tmp/microsoft-ubuntu-snapshot";
const hash = bytes => crypto.createHash("sha256").update(bytes).digest("hex");
const suites = ["resolute", "resolute-updates", "resolute-backports", "resolute-security"];
const hosts = new Set(["archive.ubuntu.com", "security.ubuntu.com", "us-east-2.ec2.archive.ubuntu.com"]);
function save(relative, bytes) {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
}
function capture() {
    fs.mkdirSync(directory, { recursive: true });
    const releases = new Map();
    const lists = "/var/lib/apt/lists";
    for (const suite of suites) {
        const files = fs.readdirSync(lists).filter(file =>
            /^(archive|security)\.ubuntu\.com_ubuntu_dists_/.test(file) && file.endsWith("_" + suite + "_InRelease")
        );
        if (files.length !== 1) throw new Error("missing or ambiguous authenticated release: " + suite);
        const file = path.join(lists, files[0]);
        execFileSync("gpgv", ["--keyring", "/usr/share/keyrings/ubuntu-archive-keyring.gpg", file], { stdio: "pipe" });
        const bytes = fs.readFileSync(file);
        const shaSection = bytes.toString().match(/^SHA256:\n((?: .+\n)+)/m);
        if (!shaSection) throw new Error("missing SHA256 release table");
        const entries = new Map(shaSection[1].trim().split("\n").map(line => {
            const [digest, size, name] = line.trim().split(/\s+/);
            return [name, { digest, size: Number(size) }];
        }));
        releases.set(suite, entries);
        save("ubuntu/dists/" + suite + "/InRelease", bytes);
    }
    const rows = execFileSync("apt-get", ["indextargets", "--format", "$(URI)|$(FILENAME)|$(IDENTIFIER)"], {
        encoding: "utf8",
    });
    let count = 0;
    for (const row of rows.trim().split("\n")) {
        const [uri, file, identifier] = row.split("|");
        if (identifier !== "Packages") continue;
        const url = new URL(uri);
        if (!hosts.has(url.hostname)) throw new Error("unexpected snapshot source");
        const match = url.pathname.match(/^\/ubuntu\/dists\/([^/]+)\/(.+)$/);
        if (!match || !releases.has(match[1])) throw new Error("unexpected snapshot index");
        const expected = releases.get(match[1]).get(match[2]);
        if (!expected) throw new Error("index missing from signed release");
        const bytes = execFileSync("/usr/lib/apt/apt-helper", ["cat-file", file], { maxBuffer: 256 * 1024 * 1024 });
        if (bytes.length !== expected.size || hash(bytes) !== expected.digest) {
            throw new Error("index differs from signed release");
        }
        save(url.pathname.slice(1), bytes);
        // APT's Docker configuration prefers gzip indexes. Preserve the exact
        // signed compressed representation as well, so no failed upstream
        // request is needed before the local snapshot can satisfy native APT.
        const compressed = releases.get(match[1]).get(match[2] + ".gz");
        if (!compressed) throw new Error("gzip index missing from signed release");
        const compressedTarget = path.join(directory, url.pathname + ".gz");
        execFileSync("timeout", [
            "--signal=TERM",
            "--kill-after=5",
            "60",
            "/usr/lib/apt/apt-helper",
            "download-file",
            "https://" + url.host + url.pathname + ".gz",
            compressedTarget,
            "SHA256:" + compressed.digest,
        ], { stdio: "inherit" });
        const compressedBytes = fs.readFileSync(compressedTarget);
        if (compressedBytes.length !== compressed.size || hash(compressedBytes) !== compressed.digest) {
            throw new Error("gzip index differs from signed release");
        }
        count++;
    }
    if (count < suites.length) throw new Error("incomplete prepared package indexes");
    const packageRows = execFileSync("apt-cache", ["show", "--no-all-versions", "lsof"], { encoding: "utf8" });
    const filename = packageRows.match(/^Filename: (pool\/[^\s]+)$/m)?.[1];
    const digest = packageRows.match(/^SHA256: ([a-f0-9]{64})$/m)?.[1];
    if (!filename || !digest) throw new Error("missing native lsof resolution evidence");
    const downloads = path.join(directory, "download");
    fs.mkdirSync(downloads);
    execFileSync("timeout", ["--signal=TERM", "--kill-after=5", "60", "apt-get", "download", "lsof"], {
        cwd: downloads,
        stdio: "inherit",
    });
    const packages = fs.readdirSync(downloads).filter(file => file.endsWith(".deb"));
    if (packages.length !== 1) throw new Error("missing native lsof download");
    const bytes = fs.readFileSync(path.join(downloads, packages[0]));
    if (hash(bytes) !== digest) throw new Error("lsof differs from native package index");
    save("ubuntu/" + filename, bytes);
    fs.rmSync(downloads, { recursive: true });
    console.log("UBUNTU_SIGNED_SNAPSHOT_PREPARED indexes=" + count);
}
function serve() {
    const respond = (request, response) => {
        try {
            if (request.url === "/health") {
                response.end("ready");
                return;
            }
            const url = new URL(request.url, "https://" + request.headers.host);
            if (!hosts.has(url.hostname) || !["http:", "https:"].includes(url.protocol)) {
                throw new Error("unsupported replay request");
            }
            const target = path.resolve(directory, "." + decodeURIComponent(url.pathname));
            if (!target.startsWith(directory + "/ubuntu/") || !fs.statSync(target).isFile()) {
                throw new Error("snapshot miss");
            }
            response.setHeader("Content-Length", fs.statSync(target).size);
            response.writeHead(200);
            fs.createReadStream(target).pipe(response);
            console.log("UBUNTU_SNAPSHOT_REQUEST status=200 path=" + url.pathname);
        } catch {
            response.writeHead(503);
            response.end();
            console.log("UBUNTU_SNAPSHOT_REQUEST status=503 path=" + request.url);
        }
    };
    https.createServer({
        key: fs.readFileSync("/tmp/ubuntu-snapshot.key"),
        cert: fs.readFileSync("/usr/local/share/ca-certificates/ubuntu-snapshot.crt"),
    }, respond).listen(18443, "127.0.0.1");
    const server = http.createServer(respond);
    server.on("connect", (request, client, head) => {
        if (!["archive.ubuntu.com:443", "security.ubuntu.com:443"].includes(request.url)) {
            client.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
            return;
        }
        // CONNECT remains local. Native APT verifies the fixture certificate
        // and the untouched Ubuntu archive signature and package hashes.
        const target = net.connect(18443, "127.0.0.1", () => {
            client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length) target.write(head);
            client.pipe(target);
            target.pipe(client);
        });
        target.on("error", () => client.destroy());
        client.on("error", () => target.destroy());
        client.on("close", () => target.destroy());
    });
    server.listen(18089, "127.0.0.1", () => console.log("UBUNTU_SNAPSHOT_LISTENING"));
}
try {
    if (process.argv[2] === "capture") capture();
    else if (process.argv[2] === "serve") serve();
    else throw new Error("unknown snapshot mode");
} catch (error) {
    console.error("FIXTURE_PROVISIONING_FAILURE signed snapshot: " + error.message);
    process.exitCode = 80;
}

// Fixture-only replay of bytes authenticated by native APT during image provisioning.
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
    const lists = "/prepared/lists";
    let count = 0;
    for (const suite of suites) {
        const host = suite === "resolute-security" ? "security" : "archive";
        const prefix = path.join(lists, host + ".ubuntu.com_ubuntu_dists_" + suite + "_");
        const file = prefix + "InRelease";
        const release = execFileSync("gpgv", [
            "--keyring",
            "/usr/share/keyrings/ubuntu-archive-keyring.gpg",
            "--output",
            "-",
            file,
        ], { encoding: "utf8" });
        if (
            !/^Origin: Ubuntu$/m.test(release) || !/^Codename: resolute$/m.test(release)
            || !release.split("\n").includes("Suite: " + suite)
        ) throw new Error("unexpected Ubuntu release: " + suite);
        const root = "ubuntu/dists/" + suite + "/";
        save(root + "InRelease", fs.readFileSync(file));
        const table = release.match(/^SHA256:\n((?: .+\n)+)/m);
        if (!table) throw new Error("missing SHA256 release table");
        const entries = new Map(table[1].trim().split("\n").map(line => {
            const [digest, size, name] = line.trim().split(/\s+/);
            return [name, { digest, size: Number(size) }];
        }));
        for (const component of ["main", "universe", "restricted", "multiverse"]) {
            const name = component + "/binary-amd64/Packages";
            // Native APT omits empty targets (e.g. resolute-backports).
            if (entries.get(name)?.size === 0) continue;
            const gzip = name + ".gz";
            const expected = entries.get(gzip);
            const input = prefix + gzip.replaceAll("/", "_");
            if (!expected || !fs.existsSync(input)) throw new Error("missing signed index " + root + gzip);
            const bytes = fs.readFileSync(input);
            if (bytes.length !== expected.size || hash(bytes) !== expected.digest) {
                throw new Error("signed index digest mismatch " + root + gzip);
            }
            save(root + gzip, bytes);
            count++;
        }
    }
    console.log("UBUNTU_SIGNED_INDEXES_CHECKED indexes=" + count);
}

// Use the fresh, authenticated APT transaction to map archive cache names
// (including encoded epochs) to pool URLs. APT verifies each download again.
function packages(names) {
    const plan = execFileSync("apt-get", [
        "--print-uris",
        "--no-install-recommends",
        "-y",
        "install",
        ...names,
    ], { encoding: "utf8" });
    let count = 0;
    for (const line of plan.split("\n")) {
        if (!line.startsWith("'")) continue;
        const [source, filename] = line.split(" ");
        const url = new URL(source.slice(1, -1));
        if (
            !hosts.has(url.hostname) || !url.pathname.startsWith("/ubuntu/pool/")
            || path.basename(filename) !== filename
        ) {
            throw new Error("unexpected Ubuntu package source");
        }
        save(decodeURIComponent(url.pathname.slice(1)), fs.readFileSync(path.join("/prepared/debs", filename)));
        count++;
    }
    if (!count) throw new Error("empty Ubuntu transaction");
    console.log("UBUNTU_POOL_STAGED packages=" + count);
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
            if (process.argv[3] === "nonroot-unavailable" && /\/lsof_[^/]+\.deb$/.test(url.pathname)) {
                response.writeHead(503);
                response.end();
                console.log("UBUNTU_SNAPSHOT_REQUEST status=503 path=" + url.pathname);
                return;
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
    else if (process.argv[2] === "packages") packages(process.argv.slice(3));
    else if (process.argv[2] === "serve") serve();
    else throw new Error("unknown snapshot mode");
} catch (error) {
    console.error("FIXTURE_PROVISIONING_FAILURE signed snapshot: " + error.message);
    process.exitCode = 80;
}

#!/usr/bin/env node
const http = require("node:http");
const net = require("node:net");

function fail(message) {
    console.error(`Schedule Hosting origin validation failed: ${message}`);
    process.exit(1);
}

function isLoopback(hostname) {
    const unbracketed = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
    if (unbracketed === "localhost" || unbracketed === "::1") return true;
    return net.isIP(unbracketed) === 4 && unbracketed.startsWith("127.");
}

function parseOrigin(value, label) {
    let url;
    try {
        url = new URL(value);
    } catch {
        fail(`${label} is malformed: ${value}`);
    }
    if (
        url.protocol !== "http:" || !url.port || url.username || url.password || url.pathname !== "/"
        || url.search || url.hash || !isLoopback(url.hostname)
    ) {
        fail(`${label} must be an HTTP loopback origin with an explicit port: ${value}`);
    }
    return url;
}

function originForHostAndPort(host, port) {
    const formattedHost = net.isIP(host) === 6 && !host.startsWith("[") ? `[${host}]` : host;
    return `http://${formattedHost}:${port}`;
}

function getJson(url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, { timeout: 5000 }, response => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", chunk => body += chunk);
            response.on("end", () => {
                if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
                try {
                    resolve(JSON.parse(body));
                } catch {
                    reject(new Error("invalid JSON"));
                }
            });
        });
        request.on("timeout", () => request.destroy(new Error("request timed out")));
        request.on("error", reject);
    });
}

function probe(url) {
    return new Promise((resolve, reject) => {
        const request = http.get(url, { timeout: 5000 }, response => {
            response.resume();
            response.on("end", resolve);
        });
        request.on("timeout", () => request.destroy(new Error("request timed out")));
        request.on("error", reject);
    });
}

(async () => {
    const hubOrigin = parseOrigin(process.env.SCHEDULE_EMULATOR_HUB_ORIGIN || "", "emulator hub origin");
    let emulators;
    try {
        emulators = await getJson(new URL("/emulators", hubOrigin));
    } catch (error) {
        fail(`cannot query this invocation's emulator hub: ${error.message}`);
    }
    const hosting = emulators?.hosting;
    if (!hosting || typeof hosting.host !== "string" || !Number.isInteger(hosting.port)) {
        fail("this invocation's emulator hub did not report a Hosting emulator");
    }
    const discovered = parseOrigin(originForHostAndPort(hosting.host, hosting.port), "discovered Hosting address");
    const suppliedValue = process.env.SCHEDULE_HOSTING_ORIGIN;
    if (suppliedValue) {
        const supplied = parseOrigin(suppliedValue, "supplied Hosting address");
        if (supplied.origin !== discovered.origin) {
            fail(`supplied listener ${supplied.origin} is not this invocation's Hosting emulator ${discovered.origin}`);
        }
    }
    try {
        await probe(discovered);
    } catch (error) {
        fail(`Hosting emulator ${discovered.origin} is unavailable: ${error.message}`);
    }
    process.stdout.write(discovered.origin);
})().catch(error => fail(error.message));

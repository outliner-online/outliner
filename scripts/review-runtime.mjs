import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
    accessSync,
    closeSync,
    constants,
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
    assertRuntimeDirectory,
    firebaseCrashSummary,
    pinDirectory,
    removeRuntimeDirectory,
    reviewScratch,
} from "./review-runtime-directory.mjs";
import { portReservation, requirePortClosed } from "./review-runtime-ports.mjs";
import { createReleaseServer, releaseRuntime, releaseSocket } from "./review-runtime-release.mjs";

const entry = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const host = "127.0.0.1";
const services = ["auth", "firestore", "hosting", "functions", "storage", "hub", "logging", "eventarc", "tasks",
    "firestoreWebsocket", "client", "server"];
const firebaseServices = services.slice(0, -3);
const serverCase = "preserves attribution and revokes authority across processes, transitions and UID reuse";
const undoCase = "undo reverses the last edit, and both buttons track the history";
// The prepare child inherits IPC on fd 3 and its workspace directory on fd 4.
const workspaceFd = 4;
const [action, runtimeArg] = process.argv.slice(2);

function check(command, args, env = process.env) {
    const result = spawnSync(command, args, { encoding: "utf8", cwd: root, timeout: 15000, env });
    if (result.status !== 0) {
        throw new Error(`Prerequisite failed: ${command} ${args.join(" ")}: ${result.stderr ?? result.error}`);
    }
    return result.stdout;
}

function prerequisites(scratch) {
    if (process.platform !== "linux" || Number(process.versions.node.split(".")[0]) < 22) {
        throw new Error("Review runtime requires Linux and Node.js 22 or newer");
    }
    for (const file of [
        "client/node_modules/@playwright/test/index.mjs",
        "client/node_modules/vite/dist/node/index.js",
        "server/dist/server/src/index.js",
        "server/node_modules/.bin/mocha",
        "functions/node_modules/firebase-functions/package.json",
    ]) accessSync(join(root, file), constants.R_OK);
    // HotSpot's performance counters otherwise use /tmp/hsperfdata_<user>.
    check("bash", ["scripts/require-java-21.sh"], scratch && { ...process.env, JAVA_TOOL_OPTIONS: "-XX:-UsePerfData" });
    check("bash", ["scripts/firebase-cli.sh", "--version"]);
}

function copyWorkspace(dir) {
    const ignored = new Set([
        "node_modules",
        "logs",
        "coverage",
        "ydb",
        "test-results",
        "playwright-report",
        ".svelte-kit",
        ".vite",
        "e2e-snapshots",
        ".env.local",
        ".env",
        ".env.production",
    ]);
    for (const name of ["client", "shared", "functions"]) {
        const source = join(root, name);
        cpSync(source, join(dir, name), {
            recursive: true,
            filter: path => !ignored.has(path.slice(source.length + 1).split("/")[0]),
        });
        if (existsSync(join(source, "node_modules"))) {
            symlinkSync(join(source, "node_modules"), join(dir, name, "node_modules"));
        }
    }
    mkdirSync(join(dir, "server"));
    for (const name of ["dist", "package.json", "tests", "src", "tsconfig.json"]) {
        cpSync(join(root, "server", name), join(dir, "server", name), { recursive: true });
    }
    symlinkSync(join(root, "server/node_modules"), join(dir, "server/node_modules"));
    mkdirSync(join(dir, "scripts/ci"), { recursive: true });
    for (const name of ["run-server-test-command.sh", "ci/firefox-browser-home.cjs"]) {
        cpSync(join(root, "scripts", name), join(dir, "scripts", name));
    }
    for (const name of ["firestore.rules", "firestore.indexes.json", "storage.rules"]) {
        cpSync(join(root, name), join(dir, name));
    }
    mkdirSync(join(dir, "build"));
}

function settings(dir, ports, project) {
    const endpoint = Object.fromEntries(services.map(name => [name, `${host}:${ports[name]}`]));
    const env = {
        OUTLINER_REVIEW_RUNTIME: dir,
        NODE_ENV: "test",
        TMPDIR: join(dir, "tmp"),
        USE_FIREBASE_EMULATOR: "true",
        GCLOUD_PROJECT: project,
        GOOGLE_CLOUD_PROJECT: project,
        FIREBASE_PROJECT_ID: project,
        FIREBASE_AUTH_EMULATOR_HOST: endpoint.auth,
        FIRESTORE_EMULATOR_HOST: endpoint.firestore,
        FIREBASE_STORAGE_EMULATOR_HOST: endpoint.storage,
        VITE_FIREBASE_PROJECT_ID: project,
        VITE_FIREBASE_AUTH_DOMAIN: `${project}.firebaseapp.com`,
        VITE_FIREBASE_STORAGE_BUCKET: `${project}.appspot.com`,
        VITE_FIREBASE_EMULATOR_HOST: host,
        VITE_FIREBASE_AUTH_EMULATOR_HOST: endpoint.auth,
        VITE_AUTH_EMULATOR_PORT: String(ports.auth),
        VITE_FIRESTORE_EMULATOR_PORT: String(ports.firestore),
        VITE_STORAGE_EMULATOR_PORT: String(ports.storage),
        VITE_FIREBASE_FUNCTIONS_URL: `http://${endpoint.hosting}`,
        VITE_YJS_PORT: String(ports.server),
        VITE_YJS_API_URL: `http://${endpoint.server}`,
        VITE_YJS_WS_URL: `ws://${endpoint.server}`,
        VITE_HOST: host,
        TEST_PORT: String(ports.client),
        PLAYWRIGHT_SINGLE_SPEC_RUN: "false",
        PLAYWRIGHT_JSON_OUTPUT_NAME: join(dir, "undo-report.json"),
        E2E_DISABLE_AUTO_SNAPSHOT: "1",
        E2E_DISABLE_COVERAGE: "1",
        SERVER_TEST_FILES_ONLY: "1",
    };
    const chromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (chromium) env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = resolve(root, chromium);
    return { endpoint, env };
}

// Inherit tool and locale settings without accepting ambient application or
// Firebase configuration from the worker.
function toolEnv() {
    return Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
            /^(PATH|HOME|LANG|LC_.*|JAVA_HOME|FIREBASE_EMULATORS_PATH|PLAYWRIGHT_BROWSERS_PATH|CI)$/.test(name)
        ),
    );
}

async function supervise(dir) {
    let releaseServer;
    let scratch;
    let firebaseTmp;
    let firebaseTmpFd;
    let reservation;
    let allocation;
    let ports;
    const allocationSignal = new AbortController();
    const children = [];
    let stopping = false;
    function start(name, command, args, cwd, env) {
        if (stopping) throw new Error("Review runtime is stopping");
        const log = join(dir, `${name}.log`);
        const fd = openSync(log, "w");
        try {
            const child = spawn(command, args, {
                cwd,
                env,
                detached: true,
                stdio: ["ignore", fd, fd],
            });
            const service = { child, name, log };
            child.on("error", error => service.error = error);
            children.push(service);
            return child;
        } finally {
            closeSync(fd);
        }
    }
    function signal(sig) {
        for (const { child } of children) {
            if (!child.pid) continue;
            try {
                process.kill(-child.pid, sig);
            } catch (error) {
                if (error.code !== "ESRCH") throw error;
            }
        }
    }
    async function cleanup() {
        releaseServer?.close();
        allocationSignal.abort();
        const ports = await allocation?.catch(() => {});
        await reservation?.closeProbes();
        const exited = Promise.all(children.map(({ child }) =>
            child.exitCode !== null || child.signalCode || !child.pid
                ? Promise.resolve()
                : once(child, "exit")
        ));
        signal("SIGTERM");
        await Promise.race([delay(5000, undefined, { ref: false }), exited]);
        signal("SIGKILL");
        await Promise.race([
            exited,
            delay(5000, undefined, { ref: false }).then(() => {
                throw new Error("Review runtime services did not stop; port leases retained");
            }),
        ]);
        if (scratch && ports && children.length) {
            await Promise.all(Object.values(ports).map(port => requirePortClosed(port, host)));
        }
        try {
            removeRuntimeDirectory(dir, workspaceFd);
        } finally {
            try {
                if (firebaseTmpFd !== undefined) removeRuntimeDirectory(firebaseTmp, firebaseTmpFd);
            } finally {
                reservation?.releaseLeases();
            }
        }
    }
    async function stop(exitCode, socket) {
        if (stopping) return;
        stopping = true;
        try {
            await cleanup();
            socket?.end("released\n");
            process.exitCode = exitCode;
        } catch (error) {
            socket?.end(`${error.message}\n`);
            process.exitCode = 1;
            return error;
        } finally {
            closeSync(workspaceFd);
            if (firebaseTmpFd !== undefined) closeSync(firebaseTmpFd);
        }
    }
    process.on("SIGTERM", () => void stop(1));
    process.on("SIGINT", () => void stop(1));
    process.on("disconnect", () => {
        if (!published) void stop(1);
    });
    let published = false;
    const verifyChildren = () => {
        for (const { child, error, log, name } of children) {
            if (error || child.exitCode !== null || child.signalCode) {
                const tail = readFileSync(log, "utf8").slice(-6000);
                const unexpected = name === "firebase" && child.exitCode === 2
                    && tail.includes("An unexpected error has occurred.");
                const detail = unexpected ? `Firebase CLI cause: ${firebaseCrashSummary(workspaceFd, ports)}` : tail;
                throw new Error(
                    `${name} exited during setup: ${error ?? child.exitCode ?? child.signalCode}\n${detail}`,
                );
            }
        }
    };
    async function ready(label, probe) {
        const until = Date.now() + 120000;
        while (!stopping && Date.now() < until) {
            verifyChildren();
            if (await probe().catch(() => false)) return;
            await delay(250);
        }
        verifyChildren();
        const logs = children.map(({ name, log }) => `${name}:\n${readFileSync(log, "utf8").slice(-4000)}`);
        throw new Error(`Timed out waiting for ${label}\n${logs.join("\n")}`);
    }
    const get = (url, options = {}) => fetch(url, { ...options, signal: AbortSignal.timeout(3000) });

    try {
        assertRuntimeDirectory(dir, workspaceFd);
        scratch = reviewScratch(process.env);
        copyWorkspace(dir);
        mkdirSync(join(dir, "tmp"));
        // Firebase appends fire_emu_<id>.sock to TMPDIR. Linux Unix sockets
        // have a 107-byte pathname limit, even when the checkout path is valid.
        firebaseTmp = mkdtempSync(join(scratch?.path ?? "/tmp", "outliner-review-ipc-"));
        firebaseTmpFd = pinDirectory(firebaseTmp);
        const project = `demo-review-${dir.slice(-6).toLowerCase()}${process.pid}`;
        reservation = portReservation({ scratch });
        allocation = reservation.allocate(services, host, allocationSignal.signal);
        ports = await allocation;
        if (stopping) return;
        const { endpoint, env } = settings(dir, ports, project);
        const config = JSON.parse(readFileSync(join(root, "firebase.emulator.json"), "utf8"));
        for (const name of firebaseServices) config.emulators[name] = { host, port: ports[name] };
        config.emulators.firestore.websocketPort = ports.firestoreWebsocket;
        config.emulators.singleProjectMode = true;
        writeFileSync(join(dir, "firebase.json"), JSON.stringify(config));
        const worker = toolEnv();
        const testEnv = { ...worker, ...env };
        await reservation.closeProbes();

        start("firebase", "bash", [
            join(root, "scripts/firebase-cli.sh"),
            "emulators:start",
            "--only",
            "auth,firestore,hosting,functions,storage",
            "--project",
            project,
            "--config",
            "firebase.json",
        ], dir, {
            ...worker,
            TMPDIR: firebaseTmp,
            ...(scratch && {
                // Discover the same triggers without an unassigned temporary HTTP port.
                FIREBASE_FUNCTIONS_DISCOVERY_OUTPUT_PATH: firebaseTmp,
                // The CLI launches Java from this runtime's private working directory.
                JAVA_TOOL_OPTIONS: "-XX:-UsePerfData -Djava.io.tmpdir=./tmp",
            }),
        });

        await ready("Firebase services", async () => {
            const hub = await (await get(`http://${endpoint.hub}/emulators`)).json();
            if (!firebaseServices.every(name => hub[name]?.port === ports[name])) return false;
            if (hub.firestore.webSocketPort !== ports.firestoreWebsocket) return false;
            const [auth, firestore, hosting] = await Promise.all([
                get(`http://${endpoint.auth}/identitytoolkit.googleapis.com/v1/projects/${project}/accounts:batchGet`, {
                    headers: { Authorization: "Bearer owner" },
                }),
                get(`http://${endpoint.firestore}/v1/projects/${project}/databases/(default)/documents/reviewReadiness`,
                    {
                        headers: { Authorization: "Bearer owner" },
                    }),
                get(`http://${endpoint.hosting}/api/health`),
            ]);
            return auth.ok && firestore.ok && hosting.ok && (await hosting.json()).status === "OK";
        });

        const server = join(dir, "server");
        start("server", process.execPath, ["dist/server/src/index.js"], server, {
            ...testEnv,
            LISTEN_HOST: host,
            PORT: String(ports.server),
            DATABASE_PATH: join(dir, "database"),
            ORIGIN_ALLOWLIST: `http://${endpoint.client}`,
            ALLOW_TEST_ACCESS: "true",
            DISABLE_JOB_SCHEDULER: "true",
        });
        const client = join(dir, "client");
        start("client", "bash", [
            "-c",
            'npm run paraglide:compile && exec "$@"',
            "review-client",
            process.execPath,
            join(root, "scripts/review-runtime-vite.mjs"),
            join(client, "node_modules/vite/dist/node/index.js"),
        ], client, testEnv);

        await ready("Outliner server and browser application", async () => {
            const [backend, app] = await Promise.all([
                get(`http://${endpoint.server}/health`),
                get(`http://${endpoint.client}/`),
            ]);
            return backend.ok && (await backend.json()).firebase === "ready"
                && app.ok && (await app.text()).includes('data-testid="sveltekit-shell"');
        });

        // Launch once to catch missing browser executables and system libraries
        // before publishing a runnable contract.
        const browserCheck = start("browser-check", process.execPath, [
            "--input-type=module",
            "-e",
            `import { chromium } from "@playwright/test";
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, timeout: 15000 });
await browser.close();`,
        ], client, testEnv);
        const [browserStatus] = await once(browserCheck, "exit");
        if (browserStatus !== 0) verifyChildren();
        children.pop();

        if (stopping) return;
        assertRuntimeDirectory(dir, workspaceFd);
        process.chdir(`/proc/self/fd/${workspaceFd}`);
        releaseServer = createReleaseServer(dir, workspaceFd, socket => stop(0, socket));
        releaseServer.listen(releaseSocket);
        await once(releaseServer, "listening");

        const serverReport = join(dir, "server-report.json");
        const invocation = (cwd, command, report, args) => ({ cwd, command, args, env, report });
        const contract = {
            version: 1,
            status: "ready",
            scratch,
            project,
            endpoints: endpoint,
            server: invocation(dir, "bash", serverReport, [
                "scripts/run-server-test-command.sh",
                "tests/agent-accounts.emulator.ts",
                "--grep",
                `^agent accounts with Auth and Firestore emulators ${serverCase}$`,
                "--reporter",
                "json",
                "--reporter-option",
                `output=${serverReport}`,
            ]),
            undo: invocation(client, process.execPath, env.PLAYWRIGHT_JSON_OUTPUT_NAME, [
                "node_modules/@playwright/test/cli.js",
                "test",
                "e2e/new/und-toolbar-undo-redo-6f0ad251.spec.ts",
                "--project=new-5",
                "--grep",
                undoCase,
                "--workers=1",
                "--retries=0",
            ]),
            release: { cwd: root, command: process.execPath, args: [entry, "release", dir] },
        };
        verifyChildren();
        published = true;
        process.send({ contract }, error => {
            if (error) void stop(1);
            else process.disconnect();
        });
    } catch (error) {
        const cleanupError = await stop(1);
        const message = cleanupError ? `${error.message}\nCleanup failed: ${cleanupError.message}` : error.message;
        if (process.connected) process.send({ error: message }, () => process.disconnect());
    }
}

async function prepare() {
    prerequisites(reviewScratch(process.env));
    const dir = mkdtempSync(join(root, ".review-runtime-"));
    const fd = pinDirectory(dir);
    let supervisor;
    try {
        supervisor = spawn(process.execPath, [entry, "supervise", dir], {
            detached: true,
            stdio: ["ignore", "ignore", "ignore", "ipc", fd],
        });
        const interrupt = () => supervisor.kill();
        process.once("SIGTERM", interrupt);
        process.once("SIGINT", interrupt);
        const result = await Promise.race([
            once(supervisor, "message").then(([message]) => message),
            once(supervisor, "exit").then(([status]) => ({ error: `Supervisor exited (${status})` })),
        ]);
        process.removeListener("SIGTERM", interrupt);
        process.removeListener("SIGINT", interrupt);
        if (!result.contract) throw new Error(result.error);
        supervisor.unref();
        console.log(JSON.stringify(result.contract));
    } catch (error) {
        if (!supervisor?.pid) removeRuntimeDirectory(dir, fd);
        throw error;
    } finally {
        closeSync(fd);
    }
}

try {
    if (action === "prepare" && !runtimeArg) await prepare();
    else if (action === "release" && runtimeArg) await releaseRuntime(runtimeArg);
    else if (action === "supervise" && runtimeArg && process.send) await supervise(runtimeArg);
    else throw new Error("Usage: node scripts/review-runtime.mjs prepare | release <runtime-directory>");
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}

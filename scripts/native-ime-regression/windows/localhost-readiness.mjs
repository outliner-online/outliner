import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const urls = [
    "http://127.0.0.1:7090/",
    "http://127.0.0.1:7093/health",
    "http://127.0.0.1:57070/api/health",
    "http://127.0.0.1:59099/",
    "http://127.0.0.1:58080/",
];

async function probe(url, timeoutMs) {
    try {
        // Avoid stale connections across WSL startup and reject redirects to another service.
        const response = await fetch(url, {
            headers: { Connection: "close" },
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
        });
        await response.arrayBuffer();
        return { status: response.status };
    } catch (error) {
        return { error: error.cause?.code ?? error.name, message: error.message };
    }
}

export async function waitForServices(targets, budgetMs) {
    const deadline = performance.now() + budgetMs;
    for (;;) {
        const timeout = Math.max(1, Math.min(10000, Math.ceil(deadline - performance.now())));
        const results = await Promise.all(targets.map(url => probe(url, timeout)));
        const observations = Object.fromEntries(targets.map((url, index) => [url, results[index]]));
        const services = Object.fromEntries(targets.map((url, index) => [url, results[index].status === 200]));
        const ready = Object.values(services).every(Boolean);
        if (ready || performance.now() + 250 >= deadline) return { ready, services, observations };
        await sleep(250);
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [source, output] = process.argv.slice(2);
    const deadlineSeconds = 300;
    const result = await waitForServices(urls, deadlineSeconds * 1000);
    writeFileSync(output, JSON.stringify({ source, deadlineSeconds, ...result }, null, 2));
    if (!result.ready) {
        console.error(result.observations);
        process.exitCode = 1;
    }
}

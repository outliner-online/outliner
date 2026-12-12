const fs = require("node:fs");
const { mark } = require("./compose-progress.cjs");

module.exports = class ComposeReporter {
    onEnd(result) {
        const progress = process.env.COMPOSE_CI_PROGRESS;
        if (!progress) return;
        if (!["passed", "failed", "timedout", "interrupted"].includes(result.status)) {
            throw new Error("Unknown Playwright result");
        }
        fs.writeFileSync(`${progress}.result.tmp`, JSON.stringify({ status: result.status }));
        fs.renameSync(`${progress}.result.tmp`, `${progress}.result`);
    }

    onTestBegin() {
        mark("test-begin");
    }
};

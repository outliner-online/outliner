const fs = require("node:fs");
const { mark } = require("./compose-progress.cjs");

module.exports = class ComposeReporter {
    onTestEnd(test, result) {
        if (test.location.file.endsWith("/onp-compose-recovery-d0c5e558.spec.ts") && result.status === "passed") {
            this.recoveryPassed = true;
        }
    }

    onEnd(result) {
        const progress = process.env.COMPOSE_CI_PROGRESS;
        if (!progress) return;
        if (!["passed", "failed", "timedout", "interrupted"].includes(result.status)) {
            throw new Error("Unknown Playwright result");
        }
        if (result.status === "passed" && !this.recoveryPassed) {
            console.error("Compose recovery did not pass a real test; refusing empty or skipped browser evidence");
            return { status: "failed" };
        }
        fs.writeFileSync(`${progress}.result.tmp`, JSON.stringify({ status: result.status }));
        fs.renameSync(`${progress}.result.tmp`, `${progress}.result`);
    }

    onTestBegin() {
        mark("test-begin");
    }
};

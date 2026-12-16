import fs from "node:fs";
import path from "node:path";
import { collectedCase } from "./playwright-collection-reporter.mjs";

export default class PlaywrightEvidenceReporter {
    attempts = new Map();
    invalid = false;

    onBegin(config, suite) {
        this.shard = config.shard ? `${config.shard.current}/${config.shard.total}` : "all";
        this.cases = suite.allTests().map(test => {
            const attempts = [];
            this.attempts.set(test.id, attempts);
            return { ...collectedCase(test, config.rootDir), id: test.id, attempts };
        });
    }

    onError(error) {
        this.invalid = true;
        if (process.env.PW_EVIDENCE_PHASE === "collection") console.error(error.message);
    }

    onTestEnd(test, result) {
        const attempts = this.attempts.get(test.id);
        // Playwright can swallow reporter exceptions. Persist unknown events as a hard failure.
        if (!attempts) this.invalid = true;
        else attempts.push({ retry: result.retry, status: result.status, expected: test.expectedStatus });
    }

    onEnd(result) {
        const env = process.env;
        const phase = env.PW_EVIDENCE_PHASE;
        const report = {
            phase,
            status: result.status,
            invalid: this.invalid,
            scope: {
                invocation: path.basename(env.PW_EVIDENCE_DIR),
                execution: env.E2E_EXECUTION_ID,
                commit: env.PW_EVIDENCE_CHECKOUT,
                project: env.E2E_PROJECT,
                browser: env.E2E_BROWSER,
                shard: this.shard,
            },
            cases: this.cases,
        };
        fs.writeFileSync(path.join(env.PW_EVIDENCE_DIR, phase + ".json"), JSON.stringify(report), { flag: "wx" });
    }
}

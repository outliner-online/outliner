"""Supervise the hosted Vitest groups. Only structured fixture events leave the runner."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid

FIXTURE = Path(__file__).resolve().parents[1] / "tests/fixtures/direct-runner-os"
PROFILES = json.loads((FIXTURE / "groups.json").read_text())
SPEC = "env-direct-runner-os-acquisition-5921b0ad.spec.ts"
CONTROLS = ("microsoft-input-missing", "microsoft-input-corrupt", "microsoft-input-expired")
PROVISIONING = {"fixture-missing", "fixture-incompatible-or-corrupt", "provisioning-deadline",
                "failure-control-timeout"}
ASSERTIONS = {"assertion-forbidden", "assertion-timing", "assertion-value", "assertion-browser",
              "assertion-readiness", "assertion-acquisition", "assertion-evidence", "scenario-error"}
EXPECTED_REFUSALS = {
    **dict.fromkeys(CONTROLS, "microsoft-admission"),
    "missing-unusable-browser": "prepared-browser",
    "prepared-inputs-missing": "prepared-inputs",
    "prepared-inputs-mismatched": "prepared-inputs",
}
FIXTURE_ERRORS = {*EXPECTED_REFUSALS.values(), "offline-prerequisite", "unknown-fixture-failure"}
STAGES = {
    "prerequisites", "mirror-profile-and-acquisition", "dpkg-repair", "independence-update",
    "independence-retry-update", "independence-download-retry", "offline-install", "browser",
    "apt-update", "apt-install", "verify-required-packages",
    "playwright-install-deps", "playwright-browser", "ready", "download-first", "retry-update",
    "download-retry", "install-no-download", "update", "legacy-ubuntu-index-preflight",
    "independence-download-first", "independence-install-no-download",
}
cancelled = False


def cancel(*_):
    global cancelled
    cancelled = True


class Group:
    def __init__(self, index, profile, directory, owner):
        self.index = index
        self.expected = {name: codes if isinstance(codes, list) else [codes] for name, codes in profile.items()}
        if "microsoft-unrelated-403" in profile:
            self.expected.update(dict.fromkeys(CONTROLS, [80]))
        self.state = dict.fromkeys(self.expected, "pending")
        self.last = {}
        self.phase = "launch"
        self.finished = False
        self.begin = time.monotonic()
        self.bad = False
        self.uses_docker = False
        self.started = {}
        self.path = Path(directory).resolve() / str(index)
        self.events = self.path.open("w+")
        self.log = open(f"job_logs/direct-runner-os-regression-{index}.log", "w")
        self.report(f"selected={len(profile)} required={len(self.expected)}")
        try:
            self.child = subprocess.Popen(
                ["bash", "scripts/run-env-tests.sh", "--isolated", SPEC],
                env={**os.environ, "DIRECT_RUNNER_OS_SCENARIOS": ",".join(profile),
                     "DIRECT_RUNNER_OS_JOURNAL": str(self.path), "DIRECT_RUNNER_OS_OWNER": owner},
                start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT)
        except OSError:
            self.unfinished("launch-failed")
            self.events.close()
            self.log.close()
            raise

    def report(self, detail):
        line = f"group={self.index} time_ms={time.time_ns() // 1000000} {detail}"
        print(line, flush=True)
        print(line, file=self.log, flush=True)

    def drain(self):
        for line in self.events:
            try:
                event = json.loads(line)
                name, phase = event["scenario"], event["phase"]
                reason = event.get("reason")
                # Never interpolate an unvalidated journal field into retained evidence.
                if name == "group" and phase == "failed":
                    if reason not in PROVISIONING:
                        raise ValueError
                    self.bad = True
                    self.report(f"outcome=failed phase={self.phase} reason={reason}")
                    continue
                if reason is not None and not (phase == "failed" or (phase == "exit" and event.get("status") == 80)):
                    raise ValueError
                if name == "group" and phase in ("preflight", "verify", "cleanup"):
                    self.uses_docker |= phase == "verify"
                    if phase != "cleanup" or self.phase == "exercise":
                        self.phase = phase
                    self.report(f"phase={phase}")
                    continue
                state = self.state[name]
                stamp = event["time"]
                if type(stamp) is not int:
                    raise ValueError
                detail = ""
                if phase == "create":
                    self.phase = "provision"
                if phase == "start":
                    self.phase = "exercise"
                    self.started[name] = stamp
                if state == "start" and phase in STAGES:
                    self.last[name] = phase
                elif (state, phase) in (("pending", "create"), ("create", "start"),
                                       ("start", "exit"), ("exit", "passed")):
                    self.state[name] = phase
                    if phase == "exit":
                        code = event["status"]
                        if type(code) is not int or code not in self.expected[name]:
                            self.bad = True
                            self.report(f"scenario={name} outcome=unexpected-exit")
                        if type(code) is int and -1 <= code <= 255:
                            detail = f" native_exit={code} elapsed_ms={stamp - self.started[name]}"
                        if code == 80:
                            if reason not in FIXTURE_ERRORS:
                                raise ValueError
                            detail += f" reason={reason}"
                            if reason != EXPECTED_REFUSALS.get(name):
                                self.bad = True
                elif phase == "failed":
                    if reason not in ASSERTIONS:
                        raise ValueError
                    detail = f" reason={reason}"
                    self.bad = True
                    self.state[name] = phase
                else:
                    self.report(f"scenario={name} invalid-transition after={state}")
                    raise ValueError
                self.report(f"scenario={name} phase={phase}{detail}")
            except (KeyError, ValueError, TypeError):
                self.bad = True
                self.report("invalid-or-duplicate-event")

    def unfinished(self, reason):
        self.report(f"outcome={reason} phase={self.phase}")
        for name, state in self.state.items():
            if state != "passed":
                self.report(f"scenario={name} outcome={reason} phase={self.last.get(name, state)}")

    def signal_tree(self, sig):
        # The group leader may already have exited while an inherited worker lives.
        try:
            os.killpg(self.child.pid, sig)
            return True
        except ProcessLookupError:
            return False

    def finish(self):
        self.drain()
        code = self.child.returncode
        ok = code == 0 and not self.bad and all(s == "passed" for s in self.state.values())
        if not ok and not cancelled:
            self.unfinished("incomplete" if code == 0 else "failed")
        self.report(f"process_exit={code} outcome={'passed' if ok else 'failed'} "
                    f"elapsed_ms={int((time.monotonic() - self.begin) * 1000)}")
        self.finished = True
        self.events.close()
        self.log.close()
        return ok


def cleanup(owner):
    # Docker daemon children are outside the Vitest process group.
    try:
        def owned():
            return subprocess.check_output(
                ["docker", "ps", "-aq", "--no-trunc", "--filter", f"label=outliner.direct-os={owner}"],
                timeout=2, text=True, stderr=subprocess.DEVNULL).split()

        ids = owned()
        if ids:
            subprocess.run(["docker", "rm", "-f", *ids], timeout=3, check=True,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return not owned()
        return True
    except (OSError, subprocess.SubprocessError):
        print("owned container cleanup failed", flush=True)
        return False


def main(selections):
    if (selections != [",".join(p) for p in PROFILES] or [len(p) for p in PROFILES] != [9, 8, 5, 5]
            or len(set().union(*PROFILES)) != 27):
        sys.exit("Invalid or duplicate direct-runner selection")
    signal.signal(signal.SIGINT, cancel)
    signal.signal(signal.SIGTERM, cancel)
    owner = uuid.uuid4().hex
    groups = []
    ok = True
    with tempfile.TemporaryDirectory() as directory:
        try:
            for index, profile in enumerate(PROFILES, 1):
                if cancelled:
                    break
                groups.append(Group(index, profile, directory, owner))
            while not cancelled and not all(g.finished for g in groups):
                for group in groups:
                    if group.finished:
                        continue
                    group.drain()
                    if group.child.poll() is not None:
                        if group.signal_tree(signal.SIGKILL):
                            group.report("outcome=orphaned-worker")
                            group.bad = True
                        ok &= group.finish()
                if not cancelled:
                    time.sleep(.1)
        except OSError:
            ok = False
            print("group supervision failed", flush=True)
        finally:
            pending = [g for g in groups if not g.finished]
            for group in pending:
                group.drain()
                group.unfinished("cancelled" if cancelled else "interrupted")
                group.bad = True
                group.signal_tree(signal.SIGTERM)
            if pending:
                time.sleep(.5)
                for group in pending:
                    group.signal_tree(signal.SIGKILL)
            try:
                for group in pending:
                    group.child.wait(timeout=1)
                    ok &= group.finish()
            finally:
                # A worker could enter verification between the cancellation
                # record and SIGKILL. Read its last events before the label sweep.
                for group in pending:
                    if not group.finished:
                        group.drain()
                if any(g.uses_docker for g in groups):
                    ok &= cleanup(owner)
        ok = ok and not cancelled and len(groups) == 4
        result = f"aggregate={'passed' if ok else 'failed'}"
        print(result, flush=True)
        with open("job_logs/direct-runner-os-regression.log", "w") as combined:
            for group in groups:
                combined.write(Path(group.log.name).read_text())
            print(result, file=combined)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

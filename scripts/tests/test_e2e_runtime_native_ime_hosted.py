"""Validate recorded GitHub API shapes and ZIP artifacts with no network access."""
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

from test_daily_e2e_runtime import ROOT, r
import yaml

sys.modules[r.__name__] = r
hosted = r.hosted_ime_module()
HEAD, BASE, MERGE = "a" * 40, "b" * 40, "c" * 40
IMAGE = r.IMAGE + "@sha256:" + "d" * 64
POINTER = "sha256:" + "e" * 64


class HostedEvidence(unittest.TestCase):
    def test_checks_actual_attempt_workflow_conclusions_and_skipped_setup(self):
        record = dict(id=15, run_attempt=2, repository=dict(full_name=r.REPO),
                      path=hosted.CONSUMER, status="completed", event="pull_request", head_sha=HEAD)
        jobs = dict(total_count=2, jobs=[
            dict(name=hosted.preview_job(MERGE), status="completed", conclusion="success"),
            dict(name="Ubuntu Firefox setup (fresh)", status="completed", conclusion="skipped"),
        ])
        checked = {hosted.preview_job(MERGE): "success"}
        hosted.validate_attempt(record, jobs, 15, 2, hosted.CONSUMER, {"pull_request"}, checked, editor_only=True)
        for altered in (dict(record, run_attempt=1), dict(record, event="workflow_dispatch"),
                        dict(record, path=hosted.PRODUCER), dict(record, repository=dict(full_name="fork/outliner"))):
            with self.subTest(altered=altered), self.assertRaises(r.ProtocolError):
                hosted.validate_attempt(altered, jobs, 15, 2, hosted.CONSUMER, {"pull_request"}, checked)
        with self.assertRaisesRegex(r.ProtocolError, "Unexpected hosted job outcome"):
            hosted.validate_attempt(record, jobs, 15, 2, hosted.CONSUMER, {"pull_request"},
                                    {hosted.preview_job("f" * 40): "success"}, editor_only=True)
        with self.assertRaisesRegex(r.ProtocolError, "Incomplete hosted job list"):
            hosted.validate_attempt(record, dict(jobs, total_count=3), 15, 2, hosted.CONSUMER, {"pull_request"}, checked)
        jobs["jobs"][1]["conclusion"] = "success"
        with self.assertRaisesRegex(r.ProtocolError, "Setup matrix ran"):
            hosted.validate_attempt(record, jobs, 15, 2, hosted.CONSUMER, {"pull_request"}, checked, editor_only=True)

    def test_checks_git_origin_and_forbids_changes_to_the_evidence_producer(self):
        identity = dict(head=HEAD, base=BASE, checkout=MERGE, triggerMerge=MERGE,
                        headRepository="fork/outliner", baseRepository=r.REPO, baseRef="main")
        record = dict(head_sha=HEAD, head_repository=dict(full_name="fork/outliner", fork=True))
        self.assertEqual(hosted.preview_origin(record, identity, True), (HEAD, MERGE, MERGE))
        with self.assertRaises(r.ProtocolError):
            hosted.preview_origin(record, identity, False)
        with self.assertRaises(r.ProtocolError):
            hosted.preview_origin(dict(record, head_repository=dict(full_name="fork/outliner", fork=False)),
                                  identity, True)
        with self.assertRaises(r.ProtocolError):
            hosted.preview_origin(record, dict(identity, checkout=HEAD), True)
        changes = dict(status="ahead", merge_base_commit=dict(sha=BASE),
                       files=[dict(filename="client/src/lib/Cursor.ts", status="modified")])
        hosted.verify_editor_changes(changes, BASE)
        changes["files"].append(dict(filename=".github/workflows/native-ime-regression.yml", status="modified"))
        with self.assertRaisesRegex(r.ProtocolError, "only editor sources"):
            hosted.verify_editor_changes(changes, BASE)

    def test_preview_uses_trusted_merge_parents_when_event_base_is_stale(self):
        identity = dict(head=HEAD, base="f" * 40, triggerMerge=MERGE, baseRepository=r.REPO, baseRef="main")
        changes = dict(status="ahead", merge_base_commit=dict(sha=BASE),
                       files=[dict(filename="client/src/lib/Cursor.ts", status="modified")])
        commit_path = "/git/commits/" + MERGE
        main_path = f"/compare/{BASE}...main?per_page=1"
        head_path = f"/compare/{BASE}...{HEAD}?per_page=1"
        merge_path = f"/compare/{BASE}...{MERGE}?per_page=1"
        responses = {
            commit_path: dict(sha=MERGE, parents=[dict(sha=BASE), dict(sha=HEAD)]),
            main_path: dict(merge_base_commit=dict(sha=BASE)),
            head_path: changes,
            merge_path: changes,
        }
        for repo, fork, checkout in ((r.REPO, False, HEAD), ("fork/outliner", True, MERGE)):
            record = dict(head_sha=HEAD, head_repository=dict(full_name=repo, fork=fork))
            origin = dict(identity, headRepository=repo, checkout=checkout)
            self.assertEqual(hosted.verify_preview_revision(responses, record, origin, fork), checkout)
            for path, value, failure in (
                (commit_path, dict(sha=MERGE, parents=[dict(sha=BASE), dict(sha="9" * 40)]), "PR merge"),
                (main_path, dict(merge_base_commit=dict(sha="f" * 40)), "trusted main"),
                (head_path, dict(changes, status="diverged"), "only editor sources"),
                (merge_path, dict(changes, files=[dict(filename="scripts/poc/native-ime/setup.sh", status="modified")]),
                 "only editor sources"),
            ):
                with self.subTest(fork=fork, path=path), self.assertRaisesRegex(r.ProtocolError, failure):
                    hosted.verify_preview_revision(dict(responses, **{path: value}), record, origin, fork)

    def test_receipt_must_bind_exact_image_pointer_and_attempt(self):
        result = dict(image=IMAGE, pointerDigest=POINTER, sourceCommit=HEAD)
        receipt = dict(schema=1, image=IMAGE, pointerDigest=POINTER, sourceCommit=HEAD, run="15-2")
        hosted.verify_promotion_receipt(receipt, result, dict(head_sha=HEAD), "15-2")
        for changed in (dict(receipt, run="15-1"), dict(receipt, pointerDigest="sha256:" + "f" * 64),
                        dict(receipt, image=IMAGE[:-1] + "e")):
            with self.assertRaises(r.ProtocolError):
                hosted.verify_promotion_receipt(changed, result, dict(head_sha=HEAD), "15-2")

    def test_successful_qualification_job_identity_binds_exact_inputs_without_an_artifact(self):
        qualification = dict(schema=2, image=IMAGE, pointerDigest=POINTER, verification="15-2",
                             runs=dict(compare="11-1", sameRepositoryPr="12-1", forkPr="13-1"))
        record = dict(id=15, run_attempt=2, path=hosted.QUALIFIER, repository=dict(full_name=r.REPO),
                      head_repository=dict(full_name=r.REPO), head_branch="main", status="completed",
                      event="workflow_dispatch", head_sha=BASE)
        jobs = dict(total_count=1,
                    jobs=[dict(name=hosted.qualification_job(qualification), status="completed", conclusion="success")])
        hosted.from_main(record)
        hosted.validate_attempt(record, jobs, 15, 2, hosted.QUALIFIER, {"workflow_dispatch"},
                                {hosted.qualification_job(qualification): "success"})
        for altered in (dict(qualification, verification="15-1"),
                        dict(qualification, pointerDigest="sha256:" + "a" * 64),
                        dict(qualification, runs=dict(qualification["runs"], forkPr="12-1"))):
            with self.assertRaisesRegex(r.ProtocolError, "Unexpected hosted job outcome"):
                hosted.validate_attempt(record, jobs, 15, 2, hosted.QUALIFIER, {"workflow_dispatch"},
                                        {hosted.qualification_job(altered): "success"})

    def test_qualification_verifier_requires_first_party_main_dispatch(self):
        env = dict(GITHUB_REPOSITORY=r.REPO, GITHUB_REF="refs/heads/main",
                   GITHUB_EVENT_NAME="workflow_dispatch", GITHUB_SHA=HEAD,
                   GITHUB_WORKFLOW_REF=f"{r.REPO}/{hosted.QUALIFIER}@refs/heads/main",
                   GITHUB_RUN_ID="15", GITHUB_RUN_ATTEMPT="2")
        self.assertEqual(hosted.qualification_run(env), "15-2")
        for changed in (dict(env, GITHUB_EVENT_NAME="pull_request"),
                        dict(env, GITHUB_REF="refs/heads/feature"),
                        dict(env, GITHUB_REPOSITORY="fork/outliner")):
            with self.assertRaisesRegex(r.ProtocolError, "first-party main"):
                hosted.qualification_run(changed)

    def test_archive_only_reads_exact_named_files(self):
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr("promotion.json", json.dumps(dict(image=IMAGE)))
        self.assertEqual(json.loads(hosted.archive(data.getvalue(), {"promotion.json"})["promotion.json"]),
                         {"image": IMAGE})
        with zipfile.ZipFile(data, "a") as archive:
            archive.writestr("../outside.txt", "unexpected file")
        with self.assertRaisesRegex(r.ProtocolError, "Unexpected hosted evidence files"):
            hosted.archive(data.getvalue(), {"promotion.json"})

    def test_scratch_checkout_uses_readable_allowlisted_files_and_no_source_git_config(self):
        with tempfile.TemporaryDirectory() as temporary:
            scratch = Path(temporary)
            mounts = [scratch / name for name in ("checkout", "evidence", "failed")]
            source_mode = ROOT.stat().st_mode
            subprocess.run(["bash", "scripts/ci/prepare-native-ime-probe-checkout.sh", *map(str, mounts)],
                           cwd=ROOT, check=True, umask=0o077)
            self.assertEqual(ROOT.stat().st_mode, source_mode)
            self.assertEqual(scratch.stat().st_mode & 0o777, 0o700)
            for mount in mounts:
                self.assertEqual(mount.stat().st_mode & 0o777, 0o755)
            checkout = mounts[0]
            script = checkout / "scripts/native-ime-regression/ubuntu/run.sh"
            self.assertEqual(script.stat().st_mode & 0o777, 0o644)
            self.assertEqual(script.read_bytes(), (ROOT / script.relative_to(checkout)).read_bytes())
            self.assertEqual(subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"]),
                             subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT))
            self.assertEqual(subprocess.check_output(["git", "-C", str(checkout), "remote"]), b"")
            self.assertFalse((checkout / "client").exists())
            self.assertFalse((checkout / ".env.example").exists())
            observer = checkout / "scripts/poc/native-ime/observer.py"
            self.assertEqual(observer.read_bytes(), (ROOT / observer.relative_to(checkout)).read_bytes())
            module = subprocess.check_output(
                [sys.executable, "-IB", "-c",
                 "import sys; sys.path.insert(0, sys.argv[1]); import panel, observer; print(observer.__file__)",
                 str(script.parent)], cwd=checkout, text=True,
            ).strip()
            self.assertEqual(Path(module), observer)

    def test_container_record_and_preview_upload_follow_process_checkout(self):
        action = yaml.safe_load((ROOT / ".github/actions/native-ime-ubuntu/action.yml").read_text())
        steps = {step["name"]: step for step in action["runs"]["steps"]}
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            checkout, host = directory / "container" / "checkout", directory / "runner-host" / "checkout"
            checkout.parent.mkdir()
            host.mkdir(parents=True)
            subprocess.run(["bash", "scripts/ci/prepare-native-ime-probe-checkout.sh", str(checkout)],
                           cwd=ROOT, check=True)
            sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
            envfile = directory / "github-env"
            resolution = dict(image=IMAGE, runtime="native-ime", bootstrap=False, pointerDigest=POINTER)
            env = dict(os.environ, GITHUB_WORKSPACE=str(host), GITHUB_ENV=str(envfile),
                       GIT_CONFIG_GLOBAL=str(directory / "git-config"),
                       IME_ARTIFACTS=str(host / "obsolete"), IME_MODE="image",
                       IME_ARTIFACT_LANE="preview", IME_RUN_IDENTITY="125-1", IME_RUN_URL="run-url",
                       IME_RUNTIME_IMAGE=IMAGE, IME_RUNTIME_RESOLUTION=json.dumps(resolution), EXPECTED_HEAD=sha)
            subprocess.run(["bash", "-e", "-o", "pipefail", "-c", steps["Record execution identity"]["run"]],
                           cwd=checkout, env=env, check=True)
            artifact_upload = steps["Upload evidence"]["with"]["path"].splitlines()[0]
            evidence = checkout / artifact_upload / "ubuntu"
            name, location = envfile.read_text().strip().split("=", 1)
            self.assertEqual(name, "IME_ARTIFACTS")
            self.assertEqual(Path(location), evidence)
            self.assertEqual((evidence / "checkout-sha.txt").read_text().strip(), sha)
            self.assertEqual(json.loads((evidence / "runtime-resolution.json").read_text()), resolution)
            self.assertEqual(list(host.iterdir()), [])

            # Supply the rest of the observation files that the browser normally leaves.
            # The actual staging command and artifact path must consume the same tree.
            for relative in hosted.PREVIEW_FILES - {"qualification-pr.json"}:
                observation = evidence / relative
                if not observation.exists():
                    observation.parent.mkdir(parents=True, exist_ok=True)
                    observation.write_text(relative)
            event = directory / "event.json"
            event.write_text(json.dumps({"pull_request": {
                "head": {"sha": sha, "repo": {"full_name": r.REPO}},
                "base": {"sha": BASE, "repo": {"full_name": r.REPO}, "ref": "main"},
            }}))
            # The test checkout starts from the smaller probe allowlist. The hosted
            # consumer has the complete source tree, including the staging module.
            module = "scripts/ci/native_ime_hosted.py"
            (checkout / module).write_bytes((ROOT / module).read_bytes())
            stage = steps["Stage only the PR observations and revision identity for qualification"]["run"]
            subprocess.run(["bash", "-e", "-c", stage], cwd=checkout,
                           env=dict(env, **{name: location, "GITHUB_EVENT_PATH": str(event), "GITHUB_SHA": MERGE,
                                           "RUNNER_TEMP": str(host / "temp")}), check=True)
            qualification = checkout / steps["Retain PR qualification evidence"]["with"]["path"]
            self.assertEqual({str(path.relative_to(qualification)) for path in qualification.rglob("*") if path.is_file()},
                             hosted.PREVIEW_FILES)
            self.assertEqual(json.loads((qualification / "qualification-pr.json").read_text())["checkout"], sha)
            self.assertEqual((qualification / "runtime-resolution.json").read_bytes(),
                             (evidence / "runtime-resolution.json").read_bytes())
            self.assertEqual(list(host.iterdir()), [])

"""Read immutable evidence from the first-party GitHub Actions run and attempt."""
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections import Counter

from runtime_registry import REPO, NoRedirect, encode, require

API = f"https://api.github.com/repos/{REPO}"
PRODUCER = ".github/workflows/e2e-runtime.yml"
CONSUMER = ".github/workflows/native-ime-regression.yml"
QUALIFIER = ".github/workflows/native-ime-qualification.yml"
SHA = re.compile(r"[a-f0-9]{40}")
RUN = re.compile(r"[1-9][0-9]*-[1-9][0-9]*")
EVIDENCE = Path(__file__).resolve().parents[1] / "native-ime-regression"
EDITOR_PATHS = {
    "client/src/components/GlobalTextArea.svelte",
    "client/src/components/EditorOverlay.svelte",
    "client/src/components/OutlinerItem.svelte",
    "client/src/lib/compositionTextareaLayout.ts",
    "client/src/lib/KeyEventHandler.ts",
    "client/src/lib/Cursor.ts",
    "client/src/lib/cursor/CursorTextUtils.ts",
    "client/src/stores/EditorOverlayStore.svelte.ts",
}
PREVIEW_FILES = {
    "application-identity.json", "checkout-sha.txt", "commands.json", "mode.txt",
    "os-release.txt", "results.json", "run-identity.txt", "runtime-resolution.json",
    "selection-preflight/selection-preflight.json", "verdict.json", "qualification-pr.json",
    "firefox/prediction.json", "firefox/commands.json", "chrome/prediction.json", "chrome/commands.json",
}
LIMIT = 16 * 1024 * 1024


def request(opener, url, headers):
    try:
        response = opener.open(urllib.request.Request(url, headers=headers), timeout=30)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        data = response.read(LIMIT + 1)
        require(len(data) <= LIMIT, "Hosted evidence exceeds the download budget")
        return response.status, response.headers, data


class Actions:
    def __init__(self, token):
        self.headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
                        "X-GitHub-Api-Version": "2022-11-28"}
        self.opener = urllib.request.build_opener(NoRedirect)

    def get(self, path):
        status, _, data = request(self.opener, API + path, self.headers)
        require(status == 200, f"GitHub qualification evidence API returned HTTP {status}")
        return json.loads(data)

    def artifact(self, run, name):
        records = self.get(f"/actions/runs/{run}/artifacts?name={name}&per_page=100")
        entries = records["artifacts"]
        require(records["total_count"] == len(entries) == 1, "Expected one hosted artifact: " + name)
        entry = entries[0]
        require(entry["name"] == name and entry["expired"] is False and type(entry["id"]) is int
                and entry["id"] > 0, "Unavailable hosted artifact: " + name)
        status, headers, _ = request(self.opener, f"{API}/actions/artifacts/{entry['id']}/zip", self.headers)
        location = headers.get("Location", "")
        target = urllib.parse.urlsplit(location)
        require(status == 302 and target.scheme == "https" and target.hostname
                and target.port in (443, None) and not target.username and not target.password,
                "Invalid hosted artifact redirect")
        # GitHub supplies a short-lived signed URL. Credentials are scoped to the API.
        status, _, data = request(self.opener, location, {})
        require(status == 200 and entry.get("digest") == "sha256:" + hashlib.sha256(data).hexdigest(),
                "Hosted artifact download or digest verification failed")
        return data


def stage_preview(observations, event, trigger_merge, output):
    pr = json.loads(event.read_text())["pull_request"]
    origin = dict(head=pr["head"]["sha"], headRepository=pr["head"]["repo"]["full_name"],
                  base=pr["base"]["sha"], baseRepository=pr["base"]["repo"]["full_name"],
                  baseRef=pr["base"]["ref"], triggerMerge=trigger_merge, checkout=(observations / "checkout-sha.txt").read_text().strip())
    for name in PREVIEW_FILES - {"qualification-pr.json"}:
        destination = output / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(observations / name, destination)
    (output / "qualification-pr.json").write_text(json.dumps(origin) + "\n")


def archive(data, files):
    """Extract only named evidence, with bounded reads and no ZIP path traversal."""
    with zipfile.ZipFile(io.BytesIO(data)) as zipped:
        records = zipped.infolist()
        counts = Counter(item.filename for item in records if not item.is_dir())
        require(set(counts) == files and all(count == 1 for count in counts.values())
                and sum(item.file_size for item in records) <= LIMIT, "Unexpected hosted evidence files")
        return {name: zipped.read(name) for name in files}


def validate_attempt(record, results, run, attempt, workflow, events, jobs, editor_only=False):
    statuses = {"in_progress", "completed"} if workflow == PRODUCER else {"completed"}
    require(record["id"] == run and record["run_attempt"] == attempt and record["path"] == workflow
            and record["repository"]["full_name"] == REPO and record["status"] in statuses
            and record["event"] in events and SHA.fullmatch(record["head_sha"]),
            "Unexpected hosted workflow or run attempt")
    require(results["total_count"] == len(results["jobs"]), "Incomplete hosted job list")
    for name, conclusion in jobs.items():
        matching = [job for job in results["jobs"] if job["name"] == name]
        require(len(matching) == 1 and matching[0]["status"] == "completed"
                and matching[0]["conclusion"] == conclusion, "Unexpected hosted job outcome: " + name)
    if editor_only:
        require(all(job["conclusion"] == "skipped" for job in results["jobs"]
                    if job["name"].startswith(("Ubuntu Firefox setup", "ubuntu-firefox-setup-regression"))),
                "Setup matrix ran on the qualification PR")


def hosted_run(api, key, workflow, events, jobs, editor_only=False):
    require(isinstance(key, str) and RUN.fullmatch(key), "Invalid Actions run attempt")
    run, attempt = map(int, key.split("-"))
    path = f"/actions/runs/{run}/attempts/{attempt}"
    record = api.get(path)
    results = api.get(path + "/jobs?per_page=100")
    validate_attempt(record, results, run, attempt, workflow, events, jobs, editor_only)
    return run, record


def from_main(record):
    require(record["head_branch"] == "main" and record["head_repository"]["full_name"] == REPO,
            "Expected a first-party main run")


def verify_promotion(api, result):
    key = f"{result['buildRun']}-{result['buildRunAttempt']}"
    run, record = hosted_run(api, key, PRODUCER, {"schedule", "workflow_dispatch"},
                             {"build-native-ime-candidate": "success", "promote-verified-native-ime-runtime": "success"})
    from_main(record)
    files = archive(api.artifact(run, "native-ime-promotion-" + key), {"promotion.json"})
    verify_promotion_receipt(json.loads(files["promotion.json"]), result, record, key)


def verify_promotion_receipt(receipt, result, record, key):
    require(receipt == dict(schema=1, image=result["image"], pointerDigest=result["pointerDigest"],
                            sourceCommit=record["head_sha"], run=key)
            and result["sourceCommit"] == record["head_sha"], "Hosted promotion does not bind this image and pointer")


def preview_origin(record, identity, fork):
    head = identity["head"]
    checkout = identity["checkout"]
    merge = identity["triggerMerge"]
    repo = record["head_repository"]["full_name"]
    require(identity["headRepository"] == repo and (repo != REPO) == fork
            and (not fork or record["head_repository"]["fork"] is True)
            and identity["baseRepository"] == REPO and identity["baseRef"] == "main"
            and all(SHA.fullmatch(sha) for sha in (head, identity["base"], checkout, merge))
            and record["head_sha"] in (head, merge), "Wrong PR origin or tested revision")
    require(checkout == (merge if fork else head), "Preview checkout disagrees with the tested PR revision")
    return head, checkout, merge


def verify_editor_changes(changes, base):
    files = changes["files"]
    require(changes["status"] == "ahead" and changes["merge_base_commit"]["sha"] == base
            and 0 < len(files) <= len(EDITOR_PATHS)
            and all(file["filename"] in EDITOR_PATHS and file["status"] == "modified" for file in files),
            "Qualification PR must change only editor sources on the tested revision")


def verify_preview_revision(api, record, identity, fork):
    head, checkout, merge = preview_origin(record, identity, fork)
    commit = api.get("/git/commits/" + merge)
    parents = [parent["sha"] for parent in commit["parents"]]
    require(commit["sha"] == merge and len(parents) == 2 and parents[1] == head and SHA.fullmatch(parents[0]),
            "Preview workflow did not start from the PR merge")
    base = parents[0]
    require(api.get(f"/compare/{base}...main?per_page=1")["merge_base_commit"]["sha"] == base,
            "Preview PR must be based on trusted main")
    for sha in {head, merge}:
        verify_editor_changes(api.get(f"/compare/{base}...{sha}?per_page=1"), base)
    return checkout


def verify_qualification(api, result, qualification, replay):
    for lane, key in qualification["runs"].items():
        if lane == "compare":
            run, record = hosted_run(api, key, CONSUMER, {"workflow_dispatch"},
                                     {"compare-ubuntu": "success", "ubuntu-firefox-fcitx5-direct": "success",
                                      "ubuntu-firefox-fcitx5-preview": "success"})
            from_main(record)
            files = archive(api.artifact(run, "native-ime-comparison-" + key), {"comparison.json"})
            report = json.loads(files["comparison.json"])
            require(report["run"] == key and report["sha"] == record["head_sha"]
                    and report["image"] == result["image"] and report["pointerDigest"] == result["pointerDigest"]
                    and all(report[field] is True for field in ("ok", "sameRevision", "sameConversionTolerances"))
                    and set(report["lanes"]) == {"direct", "image"}
                    and all(item["outcome"] == "success" and item["errors"] == []
                            for item in report["lanes"].values()), "Hosted native comparison did not pass")
            continue
        run = int(key.split("-")[0])
        files = archive(api.artifact(run, "native-ime-qualification-" + key), PREVIEW_FILES)
        identity = json.loads(files["qualification-pr.json"])
        _, record = hosted_run(api, key, CONSUMER, {"pull_request"},
                               {"plan-ubuntu": "success", preview_job(identity["triggerMerge"]): "success"},
                               editor_only=True)
        sha = verify_preview_revision(api, record, identity, lane == "forkPr")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, data in files.items():
                target = root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(data)
            verified = replay(root, "image", sha, result["image"], key, "success")
        require(verified["errors"] == [] and verified.get("pointerDigest") == result["pointerDigest"],
                "Hosted PR evidence did not qualify the image and pointer")


def qualification_run(env):
    require(env.get("GITHUB_REPOSITORY") == REPO and env.get("GITHUB_REF") == "refs/heads/main"
            and env.get("GITHUB_EVENT_NAME") == "workflow_dispatch"
            and env.get("GITHUB_WORKFLOW_REF") == f"{REPO}/{QUALIFIER}@refs/heads/main"
            and SHA.fullmatch(env.get("GITHUB_SHA", "")), "Qualification may only run from first-party main")
    run = f"{env['GITHUB_RUN_ID']}-{env['GITHUB_RUN_ATTEMPT']}"
    require(RUN.fullmatch(run), "Invalid qualification verifier run attempt")
    return run


def preview_job(trigger_merge):
    require(isinstance(trigger_merge, str) and SHA.fullmatch(trigger_merge), "Invalid hosted preview trigger")
    return f"ubuntu-firefox-fcitx5-preview ({trigger_merge})"


def qualification_key(qualification):
    return hashlib.sha256(encode(qualification)).hexdigest()


def qualification_job(qualification):
    return f"Verify Native IME qualification ({qualification_key(qualification)})"


def verify_approved(api, qualification):
    key = qualification["verification"]
    _, record = hosted_run(api, key, QUALIFIER, {"workflow_dispatch"}, {qualification_job(qualification): "success"})
    from_main(record)

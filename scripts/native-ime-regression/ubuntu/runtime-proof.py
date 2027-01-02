"""Check offline browser evidence and bind it to the trusted candidate build."""
import importlib.util
import json
import os
from pathlib import Path
import re
import sys

from evidence import reference, require
from verdict import prediction_identity

directory, image = Path(sys.argv[1]), sys.argv[2]
# The existing registry CLI owns the trusted workflow identity.
registry_path = Path(__file__).resolve().parents[2] / "ci/e2e-runtime-registry.py"
spec = importlib.util.spec_from_file_location("e2e_runtime_registry", registry_path)
registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(registry)
identity = registry.producer_identity(os.environ)
require(image.startswith(registry.IMAGE + "@") and registry.DIGEST.fullmatch(image.split("@", 1)[1]))
require('VERSION_ID="24.04"' in (directory / "os-release.txt").read_text().splitlines()
        and "ID=ubuntu" in (directory / "os-release.txt").read_text().splitlines())
firefox = json.loads((directory / "firefox/selection-preflight.json").read_text())
reference(firefox, identity["sourceCommit"])
require(firefox["browser"] == "firefox" and firefox["version"])

chrome = json.loads((directory / "chrome/chrome-preflight.json").read_text())
commands = json.loads((directory / "chrome/commands.json").read_text())
sample = chrome["sample"]
require(chrome["ok"] is True and chrome["sha"] == identity["sourceCommit"]
        and chrome["browser"] == "chrome" and chrome["version"]
        and chrome["assertions"] and all(a["passed"] is True for a in chrome["assertions"])
        and commands[sample["command"]]["args"] == ["xdotool", "type", "--clearmodifiers", "--delay", "60", "a"]
        and prediction_identity(sample, "あ"))

negative = directory / "failed-launch"
require(not (negative / "selection-preflight.json").exists()
        and re.search(r"WebDriverException|SessionNotCreatedException|InvalidArgumentException:.*binary is not a Firefox executable", (negative / "session.log").read_text()))
proof = dict(schema=1, image=image, producer=identity, os="ubuntu-24.04",
             firefox=dict(status="passed", stages=len(firefox["samples"]), controls="passed", version=firefox["version"]),
             chrome=dict(status="passed", prediction="observed", version=chrome["version"]),
             failedLaunchRejected=True)
(directory / "proof.json").write_text(json.dumps(proof, indent=2) + "\n")

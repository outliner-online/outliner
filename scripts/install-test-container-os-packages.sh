#!/usr/bin/env bash

set -euo pipefail

# The complete acquisition path has a 180-second wall-clock budget, including
# both archive hosts and every apt update/install retry. Individual requests
# retain shorter transport timeouts so their native source/stage errors are
# normally reported before the aggregate deadline. The second host changes only
# the transport endpoint--Ubuntu's signed Release metadata and package signature
# verification remain enabled.
readonly acquisition_budget_seconds="${APT_ACQUISITION_BUDGET_SECONDS:-180}"
readonly shutdown_grace_seconds="${APT_ACQUISITION_SHUTDOWN_GRACE_SECONDS:-5}"
readonly primary_host="${APT_PRIMARY_HOST:-azure.archive.ubuntu.com}"
readonly fallback_host="${APT_FALLBACK_HOST:-archive.ubuntu.com}"
readonly apt_options=(
    -o Acquire::Retries=2
    -o Acquire::http::Timeout=15
    -o Acquire::https::Timeout=15
    -o Acquire::ForceIPv4=true
)

if (( $# == 0 )); then
    echo "usage: $0 PACKAGE [PACKAGE ...]" >&2
    exit 64
fi

if [[ ! "$acquisition_budget_seconds" =~ ^[1-9][0-9]*$ ]]; then
    echo "APT_ACQUISITION_BUDGET_SECONDS must be a positive integer." >&2
    exit 64
fi
if [[ ! "$shutdown_grace_seconds" =~ ^[1-9][0-9]*$ ]]; then
    echo "APT_ACQUISITION_SHUTDOWN_GRACE_SECONDS must be a positive integer." >&2
    exit 64
fi

# Run the complete production acquisition path under one deadline. The private
# worker mode avoids applying a fresh budget to each fallback attempt.
if [[ $1 != "--bounded-acquisition-worker" ]]; then
    set +e
    timeout --signal=TERM --kill-after="$shutdown_grace_seconds" "$acquisition_budget_seconds" \
        "$0" --bounded-acquisition-worker "$@"
    status=$?
    set -e
    if (( status == 124 || status == 137 )); then
        echo "APT package acquisition exceeded its ${acquisition_budget_seconds}-second aggregate budget." >&2
        exit 1
    fi
    exit "$status"
fi
shift

replace_archive_host() {
    # Match only active HTTP(S) archive URI authorities. Comments, options,
    # credentials, similarly named domains and separate security sources must
    # never turn an unchanged selection into an apparent fallback.
    node - "$1" "$2" <<'NODE'
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const [primary, fallback] = process.argv.slice(2);
const host = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/;
const security = /^security\.ubuntu\.com(?::[0-9]+)?$/i;
if (!host.test(primary) || !host.test(fallback) || primary.toLowerCase() === fallback.toLowerCase()
    || security.test(primary) || security.test(fallback)) process.exit(1);

const files = ["/etc/apt/sources.list"];
for (const entry of fs.readdirSync("/etc/apt/sources.list.d", { withFileTypes: true })) {
    if (entry.isFile() && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(list|sources)$/.test(entry.name)) {
        files.push("/etc/apt/sources.list.d/" + entry.name);
    }
}
function rewriteUri(uri) {
    const match = /^(https?:\/\/)([^/ \t?#@]+)(\/[^ \t?#]*)?$/i.exec(uri);
    return match && match[2].toLowerCase() === primary.toLowerCase()
        ? match[1] + fallback + (match[3] ?? "")
        : uri;
}
function rewriteParagraph(paragraph) {
    const enabled = paragraph.match(/^Enabled:[ \t]*(.*)$/im);
    if (enabled && !/^(yes|true|1)$/i.test(enabled[1].trim())) return paragraph;
    if (!/^Types:[ \t]+(?:deb|deb-src)(?:[ \t]|$)/im.test(paragraph)) return paragraph;
    return paragraph.replace(/^(URIs:[ \t]*)([^\n]*(?:\n[ \t]+[^\n]*)*)/gim, (_, field, value) =>
        field + value.replace(/(^|\s)(https?:\/\/\S+)/gi, (_, prefix, uri) => prefix + rewriteUri(uri)));
}
let changed = false;
for (const filename of files) {
    if (!fs.existsSync(filename) || !fs.lstatSync(filename).isFile()) continue;
    const original = fs.readFileSync(filename, "utf8");
    const updated = filename.endsWith(".sources")
        ? original.split(/(\n[ \t]*\n)/).map(rewriteParagraph).join("")
        : original.replace(/^([ \t]*deb(?:-src)?[ \t]+(?:\[[^\]\n]*\][ \t]+)?)(\S+)/gm,
            (_, prefix, uri) => prefix + rewriteUri(uri));
    if (updated !== original) {
        execFileSync("tee", [filename], { input: updated, stdio: ["pipe", "ignore", "inherit"] });
        changed = true;
    }
}
if (!changed) process.exit(1);
NODE
}

stage=refresh
selection=primary
trap 'echo "APT acquisition interrupted: stage=$stage source=$selection" >&2; exit 1' TERM

install_from_current_source() {
    local label=$1 install_status=0
    local install_options=()
    selection=$label
    stage=refresh
    shift
    echo "APT fetch attempt: ${label}" >&2
    rm -rf /var/lib/apt/lists/*
    local refresh_status=0
    apt-get "${apt_options[@]}" -o APT::Update::Error-Mode=any update || refresh_status=$?
    if (( refresh_status != 0 )); then
        echo "APT fetch failure: ${label}; stage=refresh native-exit=${refresh_status}" >&2
        return 1
    fi
    echo "APT fetch succeeded: ${label}" >&2
    stage=install
    echo "APT package installation attempt: ${label}" >&2
    # A trickling response can keep resetting APT's inactivity timeout.
    # Bound only the download, never interrupt dpkg to switch mirrors.
    # --foreground keeps this subprocess in the aggregate timeout group.
    if [[ $label == "primary host "* ]]; then
        stage=download
        timeout --foreground 15 apt-get "${apt_options[@]}" install -y --no-install-recommends \
            --download-only "$@" || install_status=$?
        if (( install_status != 0 )); then
            echo "APT package installation failure: ${label}; stage=download exit=${install_status}" >&2
            return 1
        fi
        install_options+=(--no-download)
        stage=install
    fi
    apt-get "${apt_options[@]}" "${install_options[@]}" install -y --no-install-recommends "$@" || install_status=$?
    if (( install_status != 0 )); then
        echo "APT package installation failure: ${label}; stage=install native-exit=${install_status}" >&2
        return 1
    fi
}

if ! install_from_current_source "primary host ${primary_host}" "$@"; then
    if ! replace_archive_host "$primary_host" "$fallback_host"; then
        echo "APT source selection unchanged; no fallback attempted for ${primary_host}." >&2
        exit 1
    fi
    echo "APT archive host rewrite: ${primary_host} -> ${fallback_host}; separately configured security sources unchanged." >&2
    if ! install_from_current_source "fallback host ${fallback_host}" "$@"; then
        echo "APT package acquisition exhausted the bounded primary and fallback attempts." >&2
        exit 1
    fi
fi

# Fail closed even if apt is accidentally wrapped or changed to suppress an
# install error: every requested dependency must be registered as installed.
stage=verify
missing=0
for package in "$@"; do
    if ! dpkg-query -W -f='${db:Status-Status}\n' "$package" 2>/dev/null | grep -qx 'installed'; then
        echo "Required OS dependency is not installed: ${package}" >&2
        missing=1
    fi
done
(( missing == 0 )) || exit 1

rm -rf /var/lib/apt/lists/*

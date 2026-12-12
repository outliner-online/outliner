const assert = require("node:assert/strict");
const test = require("node:test");
const { publicUbuntuUri, sourceDeclarations, rankedMirrors } = require("../ci/runner-public-apt-evidence.cjs");

test("public signed declarations and ranked ordering remain exact", () => {
    const sources = sourceDeclarations(`Types: deb
URIs: mirror+file:/etc/apt/apt-mirrors.txt
Suites: resolute resolute-updates resolute-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`);
    assert.equal(sources.withheld, 0);
    assert.deepEqual(sources.observed[0].suites, ["resolute", "resolute-updates", "resolute-backports"]);
    const mirrors = rankedMirrors(
        "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\nhttps://archive.ubuntu.com/ubuntu/\tpriority:2\nhttps://security.ubuntu.com/ubuntu/\tpriority:3\n",
    );
    assert.equal(mirrors.withheld, 0);
    assert.deepEqual(mirrors.observed.map(row => [row.line, row.priority]), [[1, "1"], [2, "2"], [3, "3"]]);
    assert.equal(mirrors.observed[0].uri, "http://azure.archive.ubuntu.com/ubuntu/");
});

test("private hosts, credentials, unrecognized metadata and unsafe source fields stay withheld", () => {
    for (
        const uri of ["https://user:secret@archive.ubuntu.com/ubuntu", "https://private.invalid/ubuntu",
            "https://archive.ubuntu.com/ubuntu?token=secret", "https://archive.ubuntu.com:444/ubuntu",
            "https://archive.ubuntu.com/other"]
    ) {
        assert.equal(publicUbuntuUri(uri), null);
    }
    const mirrors = rankedMirrors(
        "https://private.invalid/ubuntu priority:1\nhttps://archive.ubuntu.com/ubuntu priority:2 token:secret\nhttps://security.ubuntu.com/ubuntu priority:3\n",
    );
    assert.equal(mirrors.withheld, 2);
    assert.deepEqual(mirrors.observed.map(row => row.line), [3]);
    assert.doesNotMatch(JSON.stringify(mirrors), /secret|private/);
    const sources = sourceDeclarations(`Types: deb
URIs: https://user:secret@archive.ubuntu.com/ubuntu
Suites: resolute
Components: main
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://archive.ubuntu.com/ubuntu
Suites: resolute
Components: main
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
Trusted: yes
`);
    assert.equal(sources.withheld, 2);
    assert.deepEqual(sources.observed, []);
    assert.doesNotMatch(JSON.stringify(sources), /secret|Trusted/);
});

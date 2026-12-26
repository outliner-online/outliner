import { fstatSync, statSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { resolve } from "node:path";

export const releaseSocket = "release.sock";
const releaseTimeout = 15000;
const pathRequest = dir => JSON.stringify(["path", resolve(dir)]) + "\n";
const inodeRequest = ({ dev, ino }) => JSON.stringify(["directory", String(dev), String(ino)]) + "\n";

export function createReleaseServer(dir, fd, release) {
    const expected = [pathRequest(dir), inodeRequest(fstatSync(fd, { bigint: true }))];
    return createServer(socket => {
        let request = "";
        socket.setEncoding("utf8");
        socket.setTimeout(releaseTimeout, () => socket.destroy());
        socket.on("error", () => socket.destroy());
        function read(chunk) {
            request += chunk;
            if (expected.includes(request)) {
                socket.off("data", read);
                void release(socket);
            } else if (!expected.some(value => value.startsWith(request))) {
                socket.off("data", read);
                socket.end("Review runtime release target does not match this supervisor\n");
            }
        }
        socket.on("data", read);
    });
}

export async function releaseRuntime(dir) {
    // Preserve the requested pathname for direct release. A generic caller
    // passing a pinned fd can instead identify the directory after chdir.
    const direct = !/^\/proc\/self\/fd\/[0-9]+$/.test(dir);
    const requestedPath = direct ? pathRequest(dir) : undefined;
    process.chdir(dir);
    const request = requestedPath ?? inodeRequest(statSync(".", { bigint: true }));
    const socket = createConnection(releaseSocket);
    socket.setTimeout(releaseTimeout, () => socket.destroy(new Error("Release timed out")));
    socket.write(request);
    let response = "";
    for await (const data of socket) response += data;
    if (response !== "released\n") throw new Error(response.trim() || "Runtime did not confirm release");
}

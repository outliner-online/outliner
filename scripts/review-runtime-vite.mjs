import { pathToFileURL } from "node:url";

const { createServer } = await import(pathToFileURL(process.argv[2]));
const vite = await createServer({
    mode: "test",
    cacheDir: ".vite-review",
    server: {
        host: "127.0.0.1",
        port: Number(process.env.TEST_PORT),
        strictPort: true,
        hmr: false,
        proxy: {
            "/api": process.env.VITE_FIREBASE_FUNCTIONS_URL,
        },
    },
});
await vite.listen();

import { copyFile, mkdir } from "node:fs/promises";

const output = new URL("./out/", import.meta.url);
await mkdir(new URL("icons/", output), { recursive: true });
for (const path of ["favicon-32.png", "icons/icon-192x192.png", "billku-weave.svg"]) {
  await copyFile(new URL("../public/" + path, import.meta.url), new URL(path, output));
}

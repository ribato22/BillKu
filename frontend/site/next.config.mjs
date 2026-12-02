import { fileURLToPath } from "node:url";

const config = {
  output: "export",
  trailingSlash: true,
  images: { unoptimized: true },
  turbopack: { root: fileURLToPath(new URL("../", import.meta.url)) },
};

export default config;

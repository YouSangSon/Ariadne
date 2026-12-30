import { readFileSync } from "node:fs";

// The compiled file lies one folder deeper, below dist/.
const manifest = new URL(
  import.meta.url.endsWith(".ts") ? "../../../package.json" : "../../../../package.json",
  import.meta.url,
);

export const PACKAGE_VERSION: string = JSON.parse(readFileSync(manifest, "utf8")).version;

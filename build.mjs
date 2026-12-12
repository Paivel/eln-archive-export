// The plugin is one readable file, src/main.js; Obsidian loads it as main.js. No dependencies: node build.mjs [out]
import { copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
copyFileSync(here("./src/main.js"), here(process.argv[2] || "./main.js"));
console.log("main.js written from src/main.js");

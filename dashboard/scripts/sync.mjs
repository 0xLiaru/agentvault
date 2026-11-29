// Copies the SDK and the Anchor build output (IDL + types) into lib/ so the
// dashboard always talks to the program exactly as it was last built.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const lib = path.resolve(here, "../lib");
const copies = [
  ["sdk/index.ts", "sdk/index.ts"],
  ["target/idl/agent_vault.json", "target/idl/agent_vault.json"],
  ["target/types/agent_vault.ts", "target/types/agent_vault.ts"],
];
for (const [from, to] of copies) {
  const src = path.join(root, from);
  if (!fs.existsSync(src)) {
    console.error(`Missing ${from}. Run "anchor build" in the project root first.`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(path.join(lib, to)), { recursive: true });
  fs.copyFileSync(src, path.join(lib, to));
}
console.log("Synced SDK + IDL into dashboard/lib");

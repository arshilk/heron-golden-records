// Makes one key per role. Prints the tokens once and the API_KEYS value (hashes only) to configure.
import { createHash, randomBytes } from "node:crypto";
const tenant = process.argv[2] ?? "heron-point";
const roles = [["admin", "ops"], ["agent", "outreach-agent"], ["care_manager", "Brooks T."]];
const made = roles.map(([role, name]) => ({ tenant, role, name, token: `${role}_${randomBytes(24).toString("hex")}` }));
console.log(JSON.stringify({
  tokens: Object.fromEntries(made.map((k) => [k.role, k.token])),
  API_KEYS: JSON.stringify(made.map(({ token, ...k }) => ({ ...k, sha256: createHash("sha256").update(token).digest("hex") }))),
}, null, 2));

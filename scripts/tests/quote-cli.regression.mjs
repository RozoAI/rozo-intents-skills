import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../dist/create-payment.js", import.meta.url));
const mock = `globalThis.fetch = async (url, init) => {
  process.stderr.write(JSON.stringify({ url, body: JSON.parse(init.body) }));
  return Response.json({ mock: true });
};`;
const preload = "data:text/javascript," + encodeURIComponent(mock);
const fields = ["--source-chain", "base", "--source-token", "USDC",
  "--dest-chain", "stellar", "--dest-token", "USDC", "--dest-address", "offline-recipient",
  "--dest-amount", "2.50", "--dest-memo", "invoice-123"];

function run(args) {
  const result = spawnSync(process.execPath, ["--import", preload, cli, ...args], { encoding: "utf8" });
  return { status: result.status, output: JSON.parse(result.stdout),
    request: result.stderr ? JSON.parse(result.stderr) : undefined };
}

test("CLI quotes by default and commits the exact approved request only", () => {
  const quote = run(fields);
  assert.equal(quote.status, 0);
  assert.equal(new URL(quote.request.url).search, "?dryrun=true");
  const { orderId, digest } = quote.output.confirmation;
  const consent = ["--order-id", orderId, "--confirm-quote", digest];
  for (const [key, value] of [["--source-chain","ethereum"], ["--source-token","EURC"],
    ["--dest-chain","base"], ["--dest-address","other"], ["--dest-amount","2.51"],
    ["--dest-memo","other"], ["--dest-token","EURC"]]) {
    const changed = [...fields];
    changed[changed.indexOf(key) + 1] = value;
    const result = run([...changed, ...consent]);
    assert.equal(result.status, 1);
    assert.equal(result.request, undefined);
  }
  for (const quoteOnly of [["--dryrun"], ["--dryrun=true"], ["--dryrun=false"], ["--dryrun", "false"],
    ["--dry-run"], ["--DRYRUN"]]) {
    assert.equal(run([...fields, ...consent, ...quoteOnly]).request, undefined, quoteOnly.join(" "));
  }
  for (const repeat of [["--dest-amount", "99"], ["--dest-address", "other"], ["--confirm-quote", digest]]) {
    const result = spawnSync(process.execPath, ["--import", preload, cli, ...fields, ...consent, ...repeat], { encoding: "utf8" });
    assert.equal(result.status, 1, repeat.join(" "));
    assert.equal(result.stderr.includes("more than once"), true);
    assert.equal(result.stderr.includes("\"url\""), false, "no request may be sent");
  }
  const live = run([...fields, ...consent]);
  assert.equal(live.status, 0);
  assert.equal(new URL(live.request.url).search, "");
  assert.deepEqual(live.request.body, quote.request.body);
});

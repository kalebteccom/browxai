// Opens a session on a static page that this process serves on loopback, takes a
// snapshot and checks the heading is in it. Runs inside the reference image, with
// the SDK in process, so it needs no daemon and no network.
//
//   node snapshot-page.mjs
//
// Exit 0 when the snapshot holds the heading, 1 with one plain line on stderr
// otherwise. The file is mounted under the image user's home, so `import "browxai"`
// resolves from the image's node_modules.

import { createServer } from "node:http";
import { createBrowxai } from "browxai";

const HEADING = "Reference deployment smoke test";
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>${HEADING}</title></head>
<body><main><h1>${HEADING}</h1><p>Served from inside the container.</p>
<button type="button">Press me</button></main></body></html>`;

let browxai;
let server;
let code = 0;

function fail(message) {
  process.stderr.write(`snapshot-page: ${message}\n`);
  code = 1;
}

// One deadline for the whole run, so a wedged browser cannot hold the job.
const deadline = setTimeout(() => {
  process.stderr.write("snapshot-page: no result after 150 seconds\n");
  process.exit(1);
}, 150_000);

try {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/`;

  browxai = await createBrowxai();
  const session = "smoke";

  const opened = await browxai.open_session({ session, mode: "incognito" });
  if (!opened?.ok) throw new Error(`open_session failed: ${JSON.stringify(opened)}`);

  const nav = await browxai.navigate({ session, url, timeoutMs: 30_000 });
  if (!nav?.ok) throw new Error(`navigate to ${url} failed: ${JSON.stringify(nav)}`);

  const snapshot = await browxai.snapshot({ session });
  const text = typeof snapshot === "string" ? snapshot : JSON.stringify(snapshot);
  if (!text.includes(HEADING)) {
    throw new Error(
      `the snapshot does not hold the heading "${HEADING}". It starts: ${text.slice(0, 300)}`,
    );
  }
  process.stdout.write(`snapshot holds the heading (${text.length} characters)\n`);
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  try {
    await browxai?.close();
  } catch (error) {
    fail(`closing the SDK failed: ${error instanceof Error ? error.message : error}`);
  }
  server?.close();
  clearTimeout(deadline);
}
process.exit(code);

// CLI entry: serve the testbed app for manual inspection.
//   pnpm --filter @browxai/capability-testbed serve
import { startServer } from "./http.js";
import { surfaces } from "./registry.js";

const running = await startServer();
process.stdout.write(
  `capability-testbed serving at ${running.url} (${surfaces().length} surfaces)\n`,
);
for (const s of surfaces().slice().sort((a, b) => a.id.localeCompare(b.id))) {
  process.stdout.write(`  ${running.url}${s.path}  —  ${s.id}\n`);
}

process.on("SIGINT", () => {
  void running.close().then(() => process.exit(0));
});

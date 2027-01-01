import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_BROWXAI_SERVER_NAMES, DEFAULT_SANDBOX, resolveDogfoodConfig } from "../src/config.js";

test("wrapper config defaults to read-only sandbox and resolved Node executable", () => {
  const config = resolveDogfoodConfig(["--mock", "--run-root", "/tmp/browxai-dogfood-test"], {});
  assert.equal(DEFAULT_SANDBOX, "read-only");
  assert.equal(config.sandbox, "read-only");
  assert.equal(config.approvalPolicy, "never");
  assert.equal(config.proxyCommand, process.execPath);
  assert.deepEqual(config.browxaiServerNames, DEFAULT_BROWXAI_SERVER_NAMES);
  assert.ok(config.proxyArgsPrefix[0]?.endsWith("browxai-socket-proxy.js"));
});

test("wrapper config supports --flag=value syntax and rejects empty inline values", () => {
  const config = resolveDogfoodConfig(
    [
      "--mock",
      "--run-root=/tmp/browxai-dogfood-eq",
      "--mission=forms-input-providers",
      "--k=2",
      "--sandbox=danger-full-access",
    ],
    {},
  );
  assert.equal(config.runRoot, "/tmp/browxai-dogfood-eq");
  assert.equal(config.mission, "forms-input-providers");
  assert.equal(config.kOverride, 2);
  assert.equal(config.sandbox, "danger-full-access");
  assert.throws(
    () => resolveDogfoodConfig(["--mission="], {}),
    /missing value for --mission/,
  );
});

test("wrapper config parses DOGFOOD_BROWXAI_SERVER_NAMES and truthy DOGFOOD_HEADLESS", () => {
  const config = resolveDogfoodConfig(["--mock", "--run-root", "/tmp/browxai-dogfood-env"], {
    DOGFOOD_BROWXAI_SERVER_NAMES: " browxai , custom-browxai , browxai ",
    DOGFOOD_HEADLESS: "true",
  });
  assert.deepEqual(config.browxaiServerNames, ["browxai", "custom-browxai"]);
  assert.equal(config.headless, true);

  assert.equal(
    resolveDogfoodConfig(["--mock", "--run-root", "/tmp/browxai-dogfood-yes"], {
      DOGFOOD_HEADLESS: "yes",
    }).headless,
    true,
  );
  assert.equal(
    resolveDogfoodConfig(["--mock", "--run-root", "/tmp/browxai-dogfood-1"], {
      DOGFOOD_HEADLESS: "1",
    }).headless,
    true,
  );
  assert.equal(
    resolveDogfoodConfig(["--mock", "--run-root", "/tmp/browxai-dogfood-0"], {
      DOGFOOD_HEADLESS: "false",
    }).headless,
    false,
  );
});

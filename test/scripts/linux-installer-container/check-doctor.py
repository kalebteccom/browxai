"""Checks the `browxai doctor --json` output of an installed Linux tarball.

    python3 -I check-doctor.py DOCTOR_JSON VERSION

doctor prints {"version", "ok", "checks": [{"name", "ok", "detail", ...}]}. Which
rows exist depends on the box and on how browxai was installed: an installed
package has no `build` row, and browser or sandbox rows can fail in a bare
container. So this reads rows defensively and requires two of them only:

  runtime  ok, and its detail says this is the Linux release tarball at VERSION,
           with no `enable` hint
  node     ok

Every other row is printed with its name and status and never fails the check.
Exit 0 when both required rows pass, 1 with one plain line on stderr otherwise.
"""

import json
import sys


def fail(message):
    sys.stderr.write("check-doctor: " + message + "\n")
    sys.exit(1)


def main(argv):
    if len(argv) != 3:
        fail("usage: check-doctor.py DOCTOR_JSON VERSION")
    path, version = argv[1], argv[2]
    try:
        with open(path, encoding="utf-8") as handle:
            doc = json.load(handle)
    except (OSError, ValueError) as error:
        fail("cannot read doctor JSON from %s: %s" % (path, error))
    checks = doc.get("checks") if isinstance(doc, dict) else None
    if not isinstance(checks, list):
        fail("the doctor JSON has no checks list")

    rows = {}
    for row in checks:
        name = row.get("name") if isinstance(row, dict) else None
        if isinstance(name, str):
            rows.update({name: row})

    runtime = rows.get("runtime")
    if runtime is None:
        fail("no runtime row in the doctor output (rows: %s)" % ", ".join(sorted(rows)))
    want = "Linux release tarball (%s). Upgrade by re-running install.sh." % version
    if runtime.get("detail") != want:
        fail("runtime row says %r, expected %r" % (runtime.get("detail"), want))
    if runtime.get("ok") is not True:
        fail("runtime row is not ok: %r" % (runtime,))
    if "enable" in runtime:
        fail("runtime row still suggests %r" % (runtime.get("enable"),))

    node = rows.get("node")
    if node is None:
        fail("no node row in the doctor output (rows: %s)" % ", ".join(sorted(rows)))
    if node.get("ok") is not True:
        fail("node row is not ok: %r" % (node,))

    for name in sorted(rows):
        if name in ("runtime", "node"):
            continue
        row = rows.get(name, {})
        status = "ok" if row.get("ok") is True else "NOT OK"
        flags = [flag for flag in ("info", "warn") if row.get(flag)]
        print("  info row %s: %s%s" % (name, status, " (" + ", ".join(flags) + ")" if flags else ""))


main(sys.argv)

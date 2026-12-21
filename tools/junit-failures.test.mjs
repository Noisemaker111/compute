import { test } from "node:test";
import assert from "node:assert/strict";
import { junitFailures, junitFailuresIn } from "./junit-failures.mjs";

test("a JUnit report's failed testcases come back as file > suite > name, from bun's and node's reports", () => {
  const bun = `<testsuites><testsuite name="a.test.ts">
<testcase name="passes" classname="grp" time="0.1" file="a.test.ts" line="2" assertions="0" />
<testcase name="fails &quot;here&quot;" classname="grp" time="0.2" file="a.test.ts" line="2" assertions="1">
  <failure type="AssertionError" />
</testcase>
<testcase name="skipped" classname="grp" file="a.test.ts"><skipped /></testcase>
</testsuite></testsuites>`;
  assert.deepEqual(junitFailures(bun), ['a.test.ts > grp > fails "here"']);
  const node = `<testsuites>
<testcase name="np" time="0.0008" classname="ngrp" file="/tmp/b.test.mjs"/>
<testcase name="node fails" time="0.0012" classname="ngrp" file="/tmp/b.test.mjs" failure="1 == 2">
<failure type="testCodeFailure" message="1 == 2">x</failure>
</testcase>
</testsuites>`;
  assert.deepEqual(junitFailures(node), ["/tmp/b.test.mjs > ngrp > node fails"]);
  assert.deepEqual(junitFailuresIn("no/such/report.xml"), []);
});

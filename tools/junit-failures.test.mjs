import { test } from "node:test";
import assert from "node:assert/strict";
import { junitFailures, junitFailuresIn } from "./junit-failures.mjs";

test("a JUnit report's failed testcases come back as file > suite > name with why they failed, from bun's and node's reports", () => {
  // Shapes copied from bun 1.4 (--reporter=junit) and node 24 (--test-reporter=junit) reports of a failed expectation.
  const bun = `<testsuites><testsuite name="a.test.ts">
<testcase name="passes" classname="grp" time="0.1" file="a.test.ts" line="2" assertions="0" />
<testcase name="fails &quot;here&quot;" classname="grp" time="0.2" file="a.test.ts" line="2" assertions="1">
  <failure type="AssertionError" message="expect(received).toBeGreaterThan(expected)&#10;&#10;Expected: &gt; 3000000&#10;Received: 2213842&#10;">AssertionError: expect(received).toBeGreaterThan(expected)&#10;&#10;Expected: &gt; 3000000&#10;Received: 2213842&#10;&#10;      at &lt;anonymous&gt; (/home/u/compute/a.test.ts:57:18)&#10;</failure>
</testcase>
<testcase name="bare" classname="grp" file="a.test.ts"><failure type="AssertionError" /></testcase>
<testcase name="skipped" classname="grp" file="a.test.ts"><skipped /></testcase>
</testsuite></testsuites>`;
  assert.deepEqual(junitFailures(bun), [
    { name: 'a.test.ts > grp > fails "here"', why: "expect(received).toBeGreaterThan(expected) Expected: > 3000000 Received: 2213842 (at a.test.ts:57)" },
    { name: "a.test.ts > grp > bare", why: "AssertionError" },
  ]);
  const node = `<testsuites>
<testcase name="np" time="0.0008" classname="ngrp" file="/tmp/b.test.mjs"/>
<testcase name="node fails" time="0.0012" classname="ngrp" file="/tmp/b.test.mjs" failure="1 == 2&#10;">
<failure type="testCodeFailure" message="Expected values to be strictly equal:&#10;&#10;1 !== 2">
  cause: AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
      at TestContext.&lt;anonymous> (file:///tmp/b.test.mjs:2:34)
      at Test.runInAsyncScope (node:internal/test_runner/test:882:14)
</failure>
</testcase>
</testsuites>`;
  assert.deepEqual(junitFailures(node), [{ name: "/tmp/b.test.mjs > ngrp > node fails", why: "Expected values to be strictly equal: 1 !== 2 (at b.test.mjs:2)" }]);
  const long = `<testcase name="t" file="c.test.ts"><failure message="${"x".repeat(400)}" /></testcase>`;
  assert.equal(junitFailures(long)[0].why.length, 240);
  assert.deepEqual(junitFailuresIn("no/such/report.xml"), []);
});

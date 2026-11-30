import { test } from "node:test";
import assert from "node:assert/strict";
import { doublePostedEmployeeNames } from "./payroll-service";

test("doublePostedEmployeeNames — solo marca a quien ya está en otra planilla posteada del mes", () => {
  const posted = new Map([["harry", "Harry"], ["mercedes", "Mercedes"]]);
  assert.deepEqual(doublePostedEmployeeNames(["carolina", "harry", "mercedes", "harry"], posted), ["Harry", "Mercedes"]);
  assert.deepEqual(doublePostedEmployeeNames(["carolina", "karen"], posted), []);
});

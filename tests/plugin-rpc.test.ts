import { expect, it } from "vitest";
import * as contracts from "../shared/rpc.js";

// Importing the module runs Paseo's real defineRpc validation at load time.
it("loads all plugin RPC contracts with distinct method names", () => {
  const names = Object.values(contracts).map(({ name }) => name);
  expect(new Set(names).size).toBe(names.length);
  expect(contracts.reviewRole.name).toBe("evolution.review_role");
});

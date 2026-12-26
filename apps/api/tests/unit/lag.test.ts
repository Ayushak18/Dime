import { expect, it } from "vitest";
import { lag } from "../../src/kafka/maintenance.ts";

it("measures retained backlog without losing precision or hiding expired offsets", () => {
  expect(lag("0", "9007199254740995", "9007199254740993")).toEqual({ lag: "2", state: "tracked" });
  expect(lag("20", "30", "-1")).toEqual({ lag: "10", state: "uninitialized" });
  expect(lag("20", "30", "12")).toEqual({ lag: "10", state: "expired offsets" });
  expect(lag("20", "30", "34")).toEqual({ lag: "0", state: "offset ahead" });
});

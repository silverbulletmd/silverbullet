import { expect, test } from "vitest";
import { LimitedMap } from "./limited_map.ts";
import { sleep } from "./async.ts";

test("limited map", async () => {
  const mp = new LimitedMap<string>(3);
  mp.set("a", "a");
  mp.set("b", "b", 5);
  mp.set("c", "c");
  expect(mp.get("a")).toEqual("a");
  expect(mp.get("b")).toEqual("b");
  expect(mp.get("c")).toEqual("c");
  mp.set("d", "d");
  expect(mp.get("a")).toEqual(undefined);
  await sleep(10);
  expect(mp.get("b")).toEqual(undefined);
  expect(mp.get("c")).toEqual("c");

  console.log(mp.toJSON());
});

test("updating an existing key in a full map evicts nothing", () => {
  const mp = new LimitedMap<string>(3);
  mp.set("a", "a");
  mp.set("b", "b");
  mp.set("c", "c");
  mp.set("c", "c2");
  expect(mp.get("a")).toEqual("a");
  expect(mp.get("b")).toEqual("b");
  expect(mp.get("c")).toEqual("c2");
});

test("re-setting a key without a ttl cancels its expiry", async () => {
  const mp = new LimitedMap<string>(3);
  mp.set("x", "x", 5);
  mp.set("x", "x2");
  await sleep(15);
  expect(mp.get("x")).toEqual("x2");
});

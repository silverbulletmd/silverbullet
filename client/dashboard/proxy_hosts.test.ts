import { expect, test } from "vitest";
import { allowHostProblem } from "./proxy_hosts.ts";

test("accepts hosts, host:port and IP literals", () => {
  for (const entry of [
    "nas.test",
    " NAS.test:8080 ",
    "192.168.1.20:11434",
    "10.0.0.5",
    "[::1]:3000",
    "localhost:11434",
    "127.0.0.1:8080",
    "notlocalhost",
    "192.168.1.20",
    "::2",
  ]) {
    expect(allowHostProblem(entry), entry).toBeNull();
  }
});

test("refuses schemes, paths, empty entries and bad ports", () => {
  for (const entry of [
    "",
    "  ",
    "http://x",
    "x/y",
    "x:",
    "x:0",
    "x:70000",
    "a b",
  ]) {
    expect(allowHostProblem(entry), JSON.stringify(entry)).not.toBeNull();
  }
});

test("refuses a duplicate", () => {
  expect(allowHostProblem("nas.test", ["NAS.test"])).toMatch(/already/);
});

test("a loopback host needs a port, and the problem says how", () => {
  for (const entry of [
    "localhost",
    "LocalHost.",
    "127.0.0.1",
    "127.1.2.3",
    "::1",
    "[::1]",
    "0.0.0.0",
    "::",
    "app.localhost",
    "::ffff:127.0.0.1",
    "[::ffff:127.0.0.1]",
    "0:0:0:0:0:0:0:1",
  ]) {
    expect(allowHostProblem(entry), entry).toMatch(
      /every local port.*localhost:11434/,
    );
  }
});

test("accepts address ranges", () => {
  for (const entry of [
    "192.168.1.0/24",
    "10.0.0.0/8",
    "192.168.1.7/24",
    "192.168.1.20/32",
    "fd00::/8",
    "FE80::/10",
    "::ffff:10.0.0.0/104",
    "128.0.0.0/1",
  ]) {
    expect(allowHostProblem(entry), entry).toBeNull();
  }
});

test("refuses malformed ranges and says what is wrong", () => {
  expect(allowHostProblem("192.168.1.0/33")).toMatch(/0 to 32/);
  expect(allowHostProblem("fd00::/129")).toMatch(/0 to 128/);
  expect(allowHostProblem("192.168.1.0/")).toMatch(/0 to 32/);
  expect(allowHostProblem("192.168.1.0/24:80")).toMatch(/every port/);
  for (const entry of ["nas.test/24", "/24", "300.1.1.1/8", "[fd00::]/8"]) {
    expect(allowHostProblem(entry), entry).toMatch(/without a scheme or path/);
  }
});

test("a range that includes loopback is refused, and the problem says how", () => {
  for (const entry of [
    "127.0.0.0/8",
    "127.1.0.0/16",
    "96.0.0.0/3",
    "0.0.0.0/0",
    "0.0.0.0/32",
    "::/0",
    "::1/128",
    "::/127",
    "::ffff:0:0/96",
    "::ffff:127.0.0.0/104",
  ]) {
    expect(allowHostProblem(entry), entry).toMatch(/loopback.*localhost:11434/);
  }
});

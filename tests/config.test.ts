import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";

const KEYS = ["CHAIN_MODE", "SPENDING_CAP_ZEC", "ZKOOL_ACCOUNT"];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const emptyDir = () => mkdtempSync(join(tmpdir(), "zshield-cfg-"));

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("loadConfig", () => {
  it("defaults to mock mode with a 0.1 ZEC cap", () => {
    for (const k of KEYS) delete process.env[k];
    const c = loadConfig(emptyDir());
    assert.equal(c.chainMode, "mock");
    assert.equal(c.spendingCapZec, 0.1);
    assert.equal(c.chainNetwork, undefined);
  });
  it("maps testnet to the live adapter on testnet", () => {
    process.env.CHAIN_MODE = "testnet";
    const c = loadConfig(emptyDir());
    assert.equal(c.chainMode, "live");
    assert.equal(c.chainNetwork, "testnet");
  });
  it("rejects unknown chain modes such as mainnet", () => {
    process.env.CHAIN_MODE = "mainnet";
    assert.throws(() => loadConfig(emptyDir()), /Unknown CHAIN_MODE/);
  });
  it("rejects a non-numeric spending cap", () => {
    delete process.env.CHAIN_MODE;
    process.env.SPENDING_CAP_ZEC = "abc";
    assert.throws(() => loadConfig(emptyDir()), /SPENDING_CAP_ZEC/);
  });
  it("reads ZKOOL_ACCOUNT as a positive integer and refuses anything else", () => {
    process.env.CHAIN_MODE = "zkool";
    process.env.ZKOOL_ACCOUNT = "3";
    assert.equal(loadConfig(emptyDir()).zkoolAccount, 3);
    for (const bad of ["abc", "0", "-1", "1.5", "1e3", " ", "2147483648"]) {
      process.env.ZKOOL_ACCOUNT = bad;
      assert.throws(() => loadConfig(emptyDir()), /ZKOOL_ACCOUNT/, bad);
    }
  });
});

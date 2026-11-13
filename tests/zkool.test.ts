import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ZkoolChainAdapter, createGraphqlRunner, parseTxid, type GraphqlRunner } from "../src/chain/zkool.ts";

const UTEST = "utest1" + "q".repeat(100);
const U1 = "u1" + "q".repeat(100);
const TXID = "cd".repeat(32);

type Call = { query: string; variables: Record<string, unknown> };

function runner(ownAddress: string, calls: Call[]): GraphqlRunner {
  return async (_url, query, variables) => {
    calls.push({ query, variables });
    if (query.includes("addressByAccount")) return { addressByAccount: { ua: ownAddress } };
    if (query.includes("synchronize")) return { synchronize: 4581000 };
    if (query.includes("pay(")) return { pay: TXID };
    throw new Error(`unexpected query ${query}`);
  };
}

describe("ZkoolChainAdapter", () => {
  it("refuses to construct without testnet", () => {
    assert.throws(() => new ZkoolChainAdapter({ network: undefined }), /testnet/);
    assert.throws(() => new ZkoolChainAdapter({ network: "mainnet" }), /testnet/);
  });

  it("syncs, pays, and returns the txid", async () => {
    const calls: Call[] = [];
    const chain = new ZkoolChainAdapter({ network: "testnet", url: "http://127.0.0.1:8010", account: 2, runner: runner(UTEST, calls) });
    const receipt = await chain.pay({ amountZec: 0.01, recipient: UTEST, memo: 'order "42"' });
    assert.equal(receipt.txid, TXID);
    assert.equal(receipt.mode, "live");
    assert.ok(calls.some((c) => c.query.includes("synchronize(") && JSON.stringify(c.variables) === JSON.stringify({ accounts: [2] })));
    const pay = calls.find((c) => c.query.includes("pay("))!;
    assert.deepEqual(pay.variables, {
      account: 2,
      payment: { recipients: [{ address: UTEST, amount: "0.01000000", memo: 'order "42"' }], confirmations: 1 },
    });
  });

  it("never pastes the recipient, amount or memo into the query text", async () => {
    const calls: Call[] = [];
    const chain = new ZkoolChainAdapter({ network: "testnet", account: 2, runner: runner(UTEST, calls) });
    // The testnet check reads only the prefix, so this recipient passes it.
    const recipient = `${UTEST}", amount: 99 }, { address: "${UTEST}`;
    const memo = 'x" }], confirmations: 0 }) }\nmutation { y';
    await chain.pay({ amountZec: 0.01, recipient, memo });
    for (const { query } of calls) {
      assert.ok(!/utest1|0\.01|confirmations: 0|[0-9]/.test(query), query);
    }
    const pay = calls.find((c) => c.query.includes("pay("))!;
    assert.deepEqual((pay.variables.payment as { recipients: unknown[] }).recipients, [{ address: recipient, amount: "0.01000000", memo }]);
  });

  // An amount that is not a whole number of zatoshis would be rounded by
  // toFixed(8): under one zatoshi it becomes "0.00000000", a zero payment the
  // policy never meant, and any rounding sends a sum the policy did not check.
  it("refuses an amount that is not a whole number of zatoshis, before touching the wallet", async () => {
    for (const amountZec of [1e-9, 0.000000004, 0.123456789, 1e21]) {
      const calls: Call[] = [];
      const chain = new ZkoolChainAdapter({ network: "testnet", url: "http://127.0.0.1:8010", account: 2, runner: runner(UTEST, calls) });
      await assert.rejects(() => chain.pay({ amountZec, recipient: UTEST }), /zatoshi/, String(amountZec));
      assert.equal(calls.length, 0, String(amountZec));
    }
  });

  it("refuses an account id that is not a positive integer", () => {
    for (const account of [0, -1, 1.5, Number.NaN, 2 ** 40]) {
      assert.throws(() => new ZkoolChainAdapter({ network: "testnet", account }), /ZKOOL_ACCOUNT/);
    }
  });

  it("rejects a mainnet recipient before touching the wallet", async () => {
    const calls: Call[] = [];
    const chain = new ZkoolChainAdapter({ network: "testnet", runner: runner(UTEST, calls) });
    await assert.rejects(() => chain.pay({ amountZec: 0.01, recipient: U1 }), /Mainnet/);
    assert.equal(calls.length, 0);
  });

  it("rejects a wallet whose own address is mainnet", async () => {
    const calls: Call[] = [];
    const chain = new ZkoolChainAdapter({ network: "testnet", runner: runner(U1, calls) });
    await assert.rejects(() => chain.pay({ amountZec: 0.01, recipient: UTEST }), /Mainnet/);
    assert.ok(!calls.some((c) => c.query.includes("pay(")));
  });

  it("parses txids strictly", () => {
    assert.equal(parseTxid(TXID.toUpperCase()), TXID);
    assert.throws(() => parseTxid("nope"), /no txid/);
    assert.throws(() => parseTxid(undefined), /no txid/);
  });
});

describe("createGraphqlRunner", () => {
  it("sends the variables beside the query", async () => {
    let sent: unknown;
    const fetch = (async (_url: string, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ data: { ok: true } }));
    }) as unknown as typeof globalThis.fetch;
    assert.deepEqual(await createGraphqlRunner({ fetch })("http://zkool/", "query($a: Int!) { x(a: $a) }", { a: 1 }), { ok: true });
    assert.deepEqual(sent, { query: "query($a: Int!) { x(a: $a) }", variables: { a: 1 } });
  });

  it("treats a non-2xx answer as an error, even without a JSON body", async () => {
    const fetch = (async () => new Response("<html>bad gateway</html>", { status: 502 })) as unknown as typeof globalThis.fetch;
    await assert.rejects(() => createGraphqlRunner({ fetch })("http://zkool", "{ x }", {}), /502/);
  });

  it("gives up on a request that hangs", async () => {
    const fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as unknown as typeof globalThis.fetch;
    const started = Date.now();
    await assert.rejects(() => createGraphqlRunner({ fetch, timeoutMs: 50 })("http://zkool", "{ x }", {}), /timed out|abort/i);
    assert.ok(Date.now() - started < 2_000);
  });
});

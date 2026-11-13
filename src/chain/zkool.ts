import { createHash } from "node:crypto";
import type { ChainAdapter } from "./types.js";
import type { PaymentReceipt, PaymentRequest } from "../types.js";
import { assertTestnetAddress, NetworkError } from "./network.js";

/** 21 million ZEC, the most any Zcash amount can be. */
const MAX_MONEY_ZATS = 21_000_000 * 1e8;

export const ZEXPLORER_TESTNET = "https://zexplorer.app/testnet/tx/";

/**
 * Posts one GraphQL query with its variables and returns the data. Injectable
 * for tests. Every value goes in `variables`, never into the query text: the
 * recipient and memo come from the agent, and a quote in either could
 * otherwise add a recipient or change the amount past the policy cap.
 */
export type GraphqlRunner = (url: string, query: string, variables: Record<string, unknown>) => Promise<unknown>;

/** zkool_graphql's account ids are i32. */
export const MAX_ZKOOL_ACCOUNT = 2 ** 31 - 1;

export function createGraphqlRunner(opts: { fetch?: typeof globalThis.fetch; timeoutMs?: number } = {}): GraphqlRunner {
  const send = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? 120_000;
  return async (url, query, variables) => {
    const res = await send(`${url.replace(/\/$/, "")}/graphql`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`zkool_graphql answered ${res.status} ${res.statusText}`.trim());
    const body = (await res.json()) as { data?: unknown; errors?: { message: string }[] };
    if (body.errors?.length) throw new Error(`zkool_graphql: ${body.errors.map((e) => e.message).join("; ")}`);
    return body.data;
  };
}

export const defaultGraphqlRunner: GraphqlRunner = createGraphqlRunner();

export interface ZkoolOptions {
  network: string | undefined;
  url?: string;
  account?: number;
  runner?: GraphqlRunner;
}

/**
 * Testnet adapter backed by zkool_graphql (https://github.com/hhanh00/zkool2),
 * the wallet server with a release binary and no Rust build. Refuses to
 * construct unless network is exactly "testnet", and refuses a database that
 * reports a mainnet address.
 */
export class ZkoolChainAdapter implements ChainAdapter {
  readonly mode = "live" as const;
  readonly url: string;
  readonly account: number;
  private readonly runner: GraphqlRunner;

  constructor(opts: ZkoolOptions) {
    if (opts.network !== "testnet") {
      throw new NetworkError("zkool mode requires CHAIN_MODE=zkool with a testnet wallet. Mainnet is not supported.");
    }
    this.url = opts.url ?? "http://127.0.0.1:8000";
    this.account = opts.account ?? 1;
    if (!Number.isInteger(this.account) || this.account < 1 || this.account > MAX_ZKOOL_ACCOUNT) {
      throw new Error(`ZKOOL_ACCOUNT must be a positive integer, got ${this.account}`);
    }
    this.runner = opts.runner ?? defaultGraphqlRunner;
  }

  /** The wallet's own address, checked to be testnet before any payment. */
  async ownAddress(): Promise<string> {
    const data = (await this.runner(this.url, "query($account: Int!) { addressByAccount(idAccount: $account) { ua } }", {
      account: this.account,
    })) as {
      addressByAccount?: { ua?: string };
    };
    const ua = data?.addressByAccount?.ua;
    if (!ua) throw new Error("zkool_graphql returned no address for the account");
    assertTestnetAddress(ua);
    return ua;
  }

  async pay(req: PaymentRequest): Promise<PaymentReceipt> {
    assertTestnetAddress(req.recipient);
    if (!Number.isFinite(req.amountZec) || req.amountZec <= 0) {
      throw new Error("Amount must be positive");
    }
    // zkool takes 8 decimal places; anything finer would be rounded into a sum
    // the policy never checked (under one zatoshi, a zero payment).
    const zats = Math.round(req.amountZec * 1e8);
    if (zats < 1 || zats > MAX_MONEY_ZATS || Math.abs(req.amountZec * 1e8 - zats) > 1e-6) {
      throw new Error("Amount must be a whole number of zatoshis (at most 8 decimal places), between 1 zatoshi and 21 million ZEC");
    }
    await this.ownAddress();
    await this.runner(this.url, "mutation($accounts: [Int!]!) { synchronize(idAccounts: $accounts, fast: false) }", {
      accounts: [this.account],
    });
    const payment = {
      recipients: [{ address: req.recipient, amount: (zats / 1e8).toFixed(8), memo: req.memo ?? "" }],
      confirmations: 1,
    };
    const data = (await this.runner(this.url, "mutation($account: Int!, $payment: Payment!) { pay(idAccount: $account, payment: $payment) }", {
      account: this.account,
      payment,
    })) as { pay?: string };
    const txid = parseTxid(data?.pay);
    const viewKeyMaterial = `vk_testnet_${createHash("sha256").update(`${txid}|${req.recipient}`).digest("hex").slice(0, 32)}`;
    return { txid, amountZec: req.amountZec, recipient: req.recipient, memo: req.memo, viewKeyMaterial, mode: "live" };
  }
}

export function parseTxid(value: unknown): string {
  if (typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  throw new Error(`zkool_graphql pay returned no txid: ${String(JSON.stringify(value) ?? "undefined").slice(0, 200)}`);
}

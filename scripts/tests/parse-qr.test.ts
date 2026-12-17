import { describe, it, expect } from "vitest";
import {
  parseQR,
  formatBaseUnits,
  readAmount,
  isRefused,
  keccak256,
  toChecksumAddress,
  isValidSolanaAddress,
  type ParsedQR,
  type RefusedQR,
} from "../src/parse-qr.js";

// Public, well-formed placeholder addresses (no funds, no keys).
const EVM = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
const EVM_2 = "0x1111111111111111111111111111111111111111";
const SOL = "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9";
const XLM_G = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const XLM_C = "CAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSBFLM";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOL_USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const XLM_USDC = "asset_code=USDC&asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";

const ok = (content: string): ParsedQR => {
  const r = parseQR(content);
  if (!r || r.type === "refused") throw new Error(`expected a parsed code, got ${JSON.stringify(r)}`);
  return r;
};
const refused = (content: string): RefusedQR => {
  const r = parseQR(content);
  if (!isRefused(r)) throw new Error(`expected a refusal, got ${JSON.stringify(r)}`);
  return r;
};

describe("parseQR", () => {
  describe("plain addresses", () => {
    it("parses an EVM address without guessing the network", () => {
      const r = ok(EVM);
      expect(r).toEqual({ type: "plain-address", address: EVM, raw: EVM });
    });

    it("parses Solana and Stellar G and C addresses", () => {
      expect(ok(SOL)).toMatchObject({ type: "plain-address", chainId: 900 });
      expect(ok(XLM_G)).toMatchObject({ type: "plain-address", chainId: 1500 });
      expect(ok(XLM_C)).toMatchObject({ type: "plain-address", chainId: 1500 });
    });

    it("returns null for content that is not a payment code", () => {
      expect(parseQR("hello world")).toBeNull();
      expect(parseQR("0xinvalid")).toBeNull();
      expect(parseQR("")).toBeNull();
      expect(parseQR("https://example.com/pay")).toBeNull();
    });

    it("refuses addresses that fail their checksum or curve check", () => {
      expect(refused("0x742d35Cc6634C0532925a3b8D4C9db96C4b4d8b6").reason).toBe("invalid_address");
      expect(refused("9wFFmGphb7ys1gxkZUJ3pDQDkF1iVjU8D6S6A9VySbT9").reason).toBe("invalid_address");
      expect(refused(XLM_G.slice(0, -1) + "A").reason).toBe("invalid_address");
    });

    it("refuses token contracts and mints as recipients", () => {
      expect(refused(BASE_USDC).reason).toBe("blocked");
      expect(refused(SOL_USDC).reason).toBe("blocked");
      expect(refused("0x0000000000000000000000000000000000000000").reason).toBe("blocked");
    });

    it("names TRON addresses instead of reading them as Solana", () => {
      expect(refused("TJRabPrwbZy45sbavfcjinPJC18kjpRTv8")).toMatchObject({ reason: "unsupported_network", name: "TRON" });
    });

    it("accepts an all-uppercase EVM address in checksum form", () => {
      expect(ok("0x" + EVM.slice(2).toUpperCase()).address).toBe(EVM);
    });

    it("trims whitespace", () => {
      expect(ok(`  ${EVM}  `).address).toBe(EVM);
    });
  });

  describe("EIP-681", () => {
    it("parses a plain address with and without a chain", () => {
      expect(ok(`ethereum:${EVM}`)).toEqual({ type: "eip681", address: EVM, raw: `ethereum:${EVM}` });
      expect(ok(`ethereum:${EVM}@42161`)).toMatchObject({ address: EVM, chainId: 42161 });
      expect(ok(`ETHEREUM:${EVM}@8453`)).toMatchObject({ chainId: 8453 });
    });

    it("parses a USDC transfer with the existing output shape", () => {
      const uri = `ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=1000000`;
      expect(ok(uri)).toEqual({
        type: "eip681",
        address: EVM,
        chainId: 8453,
        token: "USDC",
        tokenAddress: BASE_USDC,
        amount: "1000000",
        decimals: 6,
        tokenAmount: "1",
        raw: uri,
      });
    });

    it("uses 18 decimals for BNB Chain USDC", () => {
      const r = ok(`ethereum:0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d@56/transfer?address=${EVM}&uint256=5000000000000000000`);
      expect(r).toMatchObject({ chainId: 56, decimals: 18, tokenAmount: "5" });
    });

    it("reads scientific notation in base units", () => {
      expect(ok(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=1.25e7`).tokenAmount).toBe("12.5");
    });

    it("accepts the pay- prefix and a zero native value", () => {
      expect(ok(`ethereum:pay-${BASE_USDC}@8453/transfer?address=${EVM}&uint256=5e6&value=0`).tokenAmount).toBe("5");
    });

    it("refuses every function other than transfer", () => {
      for (const fn of ["approve", "increaseAllowance", "transferFrom", "permit"]) {
        const r = refused(`ethereum:${BASE_USDC}@8453/${fn}?address=${EVM}&uint256=5000000`);
        expect(r.reason).toBe("contract_call");
        expect(r.message).toMatch(/final/);
      }
    });

    it("refuses call data on a plain address", () => {
      expect(refused(`ethereum:${EVM}@8453?data=0xdeadbeef`).reason).toBe("contract_call");
    });

    it("refuses repeated or unexpected parameters", () => {
      expect(refused(`ethereum:${BASE_USDC}/transfer?address=${EVM}&address=${EVM_2}&uint256=1`).reason).toBe("malformed");
      expect(refused(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=1000000&uint256=2000000`).reason).toBe("malformed");
      expect(refused(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=1000000&extra=1`).reason).toBe("contract_call");
    });

    it("refuses native coins, USDT and unknown contracts", () => {
      expect(refused(`ethereum:${EVM}?value=1e18`)).toMatchObject({ reason: "unsupported_token", name: "ETH" });
      expect(refused(`ethereum:${EVM}@56?value=1e18`)).toMatchObject({ reason: "unsupported_token", name: "BNB" });
      expect(refused(`ethereum:0xdAC17F958D2ee523a2206206994597C13D831ec7/transfer?address=${EVM}&uint256=5`)).toMatchObject({
        reason: "unsupported_token",
        name: "USDT",
      });
      expect(refused(`ethereum:0x6B175474E89094C44Da98b954EedeAC495271d0F@1/transfer?address=${EVM}&uint256=42`).reason).toBe(
        "unknown_token"
      );
      expect(refused(`ethereum:0x6B175474E89094C44Da98b954EedeAC495271d0F@10/transfer?address=${EVM}&uint256=42`).reason).toBe(
        "unsupported_network"
      );
    });

    it("refuses a contract on another network than the one named", () => {
      expect(refused(`ethereum:${BASE_USDC}@56/transfer?address=${EVM}&uint256=1000000`).reason).toBe("wrong_network");
    });

    it("refuses a token contract written as a plain address", () => {
      expect(refused(`ethereum:${BASE_USDC}@8453`).reason).toBe("malformed");
    });

    it("refuses amounts that are malformed or outside the limits", () => {
      for (const amount of ["0x10", "1.5", "1000", "10000000001", "1e99"]) {
        expect(refused(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=${amount}`).reason).toBe("amount");
      }
      expect(ok(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=10000`).tokenAmount).toBe("0.01");
      expect(ok(`ethereum:${BASE_USDC}/transfer?address=${EVM}&uint256=1e10`).tokenAmount).toBe("10000");
    });
  });

  describe("Solana Pay", () => {
    it("refuses a solana URI without spl-token as SOL, with or without amount", () => {
      expect(refused(`solana:${SOL}`)).toMatchObject({ reason: "unsupported_token", name: "SOL" });
      expect(refused(`solana:${SOL}?label=Shop`)).toMatchObject({ reason: "unsupported_token", name: "SOL" });
      expect(ok(SOL)).toMatchObject({ type: "plain-address", chainId: 900 });
    });

    it("parses a USDC request without amount", () => {
      expect(ok(`solana:${SOL}?spl-token=${SOL_USDC}`)).toEqual({
        type: "solana-pay",
        address: SOL,
        chainId: 900,
        token: "USDC",
        tokenAddress: SOL_USDC,
        raw: `solana:${SOL}?spl-token=${SOL_USDC}`,
      });
    });

    it("parses a USDC transfer with label and message", () => {
      const uri = `solana:${SOL}?amount=10.25&spl-token=${SOL_USDC}&label=Shop&message=Order%2012`;
      expect(ok(uri)).toEqual({
        type: "solana-pay",
        address: SOL,
        chainId: 900,
        token: "USDC",
        tokenAddress: SOL_USDC,
        amount: "10.25",
        tokenAmount: "10.25",
        label: "Shop",
        message: "Order 12",
        raw: uri,
      });
    });

    it("refuses a payment reference instead of dropping it", () => {
      expect(refused(`solana:${SOL}?amount=1&spl-token=${SOL_USDC}&reference=${SOL}`).reason).toBe("reference");
    });

    it("refuses a memo instead of dropping it", () => {
      expect(refused(`solana:${SOL}?amount=5&spl-token=${SOL_USDC}&memo=ThankYou`).reason).toBe("memo");
    });

    it("refuses a transaction request with a reason", () => {
      expect(refused("solana:https://example.com/pay")).toMatchObject({ reason: "special", name: "Solana Pay" });
    });

    it("refuses SOL, USDT and unknown mints", () => {
      expect(refused(`solana:${SOL}?amount=2.5`)).toMatchObject({ reason: "unsupported_token", name: "SOL" });
      expect(refused(`solana:${SOL}?amount=5&spl-token=${SOL_USDT}`)).toMatchObject({ reason: "unsupported_token", name: "USDT" });
      expect(refused(`solana:${SOL}?amount=1&spl-token=UnknownMintAddress1234567890ABCDEF12345678`).reason).toBe("unknown_token");
    });

    it("checks the amount precision and format", () => {
      expect(refused(`solana:${SOL}?amount=1.0000001&spl-token=${SOL_USDC}`).reason).toBe("amount");
      expect(refused(`solana:${SOL}?amount=1e3&spl-token=${SOL_USDC}`).reason).toBe("amount");
      expect(ok(`solana:${SOL}?amount=1.000001&spl-token=${SOL_USDC}`).tokenAmount).toBe("1.000001");
      expect(ok(`solana:${SOL}?amount=1.50000000&spl-token=${SOL_USDC}`).tokenAmount).toBe("1.5");
    });
  });

  describe("Stellar URI", () => {
    it("parses a USDC pay request with a text memo", () => {
      const uri = `web+stellar:pay?destination=${XLM_G}&amount=50&${XLM_USDC}&memo=invoice-123`;
      expect(ok(uri)).toMatchObject({
        type: "stellar-uri",
        address: XLM_G,
        chainId: 1500,
        token: "USDC",
        amount: "50",
        tokenAmount: "50",
        memo: "invoice-123",
      });
    });

    it("keeps a literal plus sign in a memo and decodes %20", () => {
      expect(ok(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&memo=A+B`).memo).toBe("A+B");
      expect(ok(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&memo=A%20B`).memo).toBe("A B");
    });

    it("checks the asset issuer", () => {
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=100&asset_code=USDC`).reason).toBe("unknown_token");
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=100&asset_code=USDC&asset_issuer=${XLM_G}`).reason).toBe(
        "unknown_token"
      );
    });

    it("refuses XLM", () => {
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=10`)).toMatchObject({ reason: "unsupported_token", name: "XLM" });
    });

    it("refuses memo types other than text and over-long memos", () => {
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&memo=1&memo_type=MEMO_ID`).reason).toBe("memo");
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&memo_type=MEMO_TEXT`).reason).toBe("memo");
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&memo=${"x".repeat(29)}`).reason).toBe("memo");
    });

    it("refuses callbacks, signatures and other networks", () => {
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&callback=url%3Ahttps%3A%2F%2Fexample.com`).reason).toBe(
        "special"
      );
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&signature=abc`).reason).toBe("special");
      expect(
        refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&network_passphrase=Test%20SDF%20Network%20%3B%20September%202015`)
          .reason
      ).toBe("unsupported_network");
    });

    it("refuses a missing destination and unknown parameters", () => {
      expect(refused(`web+stellar:pay?amount=10&${XLM_USDC}`).reason).toBe("malformed");
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1&${XLM_USDC}&foo=1`).reason).toBe("malformed");
    });

    it("rejects more than 6 decimals", () => {
      expect(refused(`web+stellar:pay?destination=${XLM_G}&amount=1.0000001&${XLM_USDC}`).reason).toBe("amount");
      expect(ok(`web+stellar:pay?destination=${XLM_G}&amount=1.000001&${XLM_USDC}`).tokenAmount).toBe("1.000001");
    });
  });

  describe("special protocols and other networks", () => {
    it("refuses BitPay, Binance Pay and WalletConnect explicitly", () => {
      expect(refused("https://bitpay.com/i/AbC123")).toMatchObject({ reason: "special", name: "BitPay" });
      expect(refused("bitcoin:?r=https://bitpay.com/i/AbC123")).toMatchObject({ reason: "special", name: "BitPay" });
      expect(refused("https://pay.binance.com/en/checkout/abc")).toMatchObject({ reason: "special", name: "Binance Pay" });
      expect(refused("wc:abc@2?relay-protocol=irn&symKey=0")).toMatchObject({ reason: "special", name: "WalletConnect" });
    });

    it("names unsupported networks", () => {
      expect(refused("bitcoin:bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toMatchObject({ reason: "unsupported_network", name: "Bitcoin" });
      expect(refused("tron:TJRabPrwbZy45sbavfcjinPJC18kjpRTv8")).toMatchObject({ reason: "unsupported_network", name: "TRON" });
    });

    it("gives every refusal a machine-readable reason and an English message", () => {
      const r = refused(`ethereum:${BASE_USDC}@8453/approve?address=${EVM}&uint256=5000000`);
      expect(r).toMatchObject({ type: "refused", refused: true, reason: "contract_call" });
      expect(r.message).toMatch(/^[\x20-\x7e]+$/);
      expect(r.message).not.toMatch(/ - |\u2013|\u2014/);
    });
  });

  describe("readAmount", () => {
    it("is exact and bounded", () => {
      expect(readAmount("007.10")).toBe("7.1");
      expect(readAmount("0.01")).toBe("0.01");
      expect(readAmount("10000")).toBe("10000");
      expect(readAmount("10000.000001")).toBeNull();
      expect(readAmount("0.009")).toBeNull();
      expect(readAmount("1.1234567")).toBeNull();
      expect(readAmount("1,5")).toBeNull();
      expect(readAmount("-1")).toBeNull();
    });
  });

  describe("address checks", () => {
    it("computes Keccak-256 and EIP-55 checksums", () => {
      const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
      expect(hex(keccak256(new Uint8Array()))).toBe("c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
      expect(hex(keccak256(new TextEncoder().encode("abc")))).toBe("4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
      expect(toChecksumAddress(BASE_USDC.toLowerCase())).toBe(BASE_USDC);
    });

    it("checks Solana addresses are on the ed25519 curve", () => {
      expect(isValidSolanaAddress(SOL)).toBe(true);
      expect(isValidSolanaAddress("9wFFmGphb7ys1gxkZUJ3pDQDkF1iVjU8D6S6A9VySbT9")).toBe(false);
    });
  });

  describe("formatBaseUnits", () => {
    it("formats exactly and trims trailing zeros", () => {
      expect(formatBaseUnits("1234567", 6)).toBe("1.234567");
      expect(formatBaseUnits("1000", 6)).toBe("0.001");
      expect(formatBaseUnits("0", 6)).toBe("0");
      expect(formatBaseUnits("2.014e18", 18)).toBe("2.014");
      expect(formatBaseUnits("123456789012345678901234567890", 18)).toBe("123456789012.34567890123456789");
    });

    it("accepts whole values written with fractional zeroes", () => {
      expect(formatBaseUnits("1000000.0", 6)).toBe("1");
      expect(formatBaseUnits("1.0e0", 6)).toBe("0.000001");
      expect(formatBaseUnits("2.50e6", 6)).toBe("2.5");
    });

    it("rejects amounts larger than uint256 without expanding them", () => {
      expect(formatBaseUnits("1e999999999", 18)).toBeUndefined();
      expect(formatBaseUnits("1e79", 18)).toBeUndefined();
      expect(formatBaseUnits("12e77", 18)).toBeUndefined();
      expect(formatBaseUnits("1e77", 18)).toBe("1" + "0".repeat(59));
    });

    it("rejects values above uint256 max that fit in 78 digits", () => {
      const max = 2n ** 256n - 1n;
      expect(formatBaseUnits(max.toString(), 0)).toBe(max.toString());
      expect(formatBaseUnits((max + 1n).toString(), 6)).toBeUndefined();
      expect(formatBaseUnits("9".repeat(78), 6)).toBeUndefined();
    });

    it("rejects fractional base units and malformed input", () => {
      expect(formatBaseUnits("1.5", 6)).toBeUndefined();
      expect(formatBaseUnits("-1", 6)).toBeUndefined();
      expect(formatBaseUnits("abc", 6)).toBeUndefined();
    });
  });
});

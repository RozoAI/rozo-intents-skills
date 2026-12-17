/**
 * Parse payment QR code content.
 *
 * Supports:
 * - EIP-681: ethereum:[pay-]<address>[@chainId][/transfer?address=<to>&uint256=<amount>]
 * - Solana Pay: solana:<address>?amount=<amount>&spl-token=<mint>[&label=...][&message=...]
 * - Stellar URI (SEP-7): web+stellar:pay?destination=<address>&amount=<amount>&asset_code=USDC&asset_issuer=...
 * - Plain addresses: 0x..., base58, G..., C...
 *
 * Everything read here is untrusted. A code is either read completely or refused with
 * an explicit reason. A parameter that changes what must be paid (a contract call, a
 * payment reference, a memo that cannot be delivered, a callback) is never dropped to
 * turn the code into a plain transfer. A refusal is final: the caller must not rebuild
 * the payment by hand from the fields it can see.
 */

import { CHAINS, PAYIN_TOKENS, PAYOUT_TOKENS, type TokenSymbol } from "./chains.js";

export interface ParsedQR {
  type: "eip681" | "solana-pay" | "stellar-uri" | "plain-address";
  address: string;
  chainId?: number;
  token?: string;
  tokenAddress?: string;
  /** Amount exactly as written in the URI. EIP-681 uses base units (wei / token units); Solana Pay and Stellar URIs use decimal token amounts. */
  amount?: string;
  /** Token decimals used to read `amount`, when known. */
  decimals?: number;
  /** Amount in whole tokens (e.g. "1.5" USDC), already checked against the payment limits. Use this for display and payment, not `amount`. */
  tokenAmount?: string;
  memo?: string;
  label?: string;
  message?: string;
  raw: string;
}

export type RefusalReason =
  | "special"
  | "contract_call"
  | "reference"
  | "memo"
  | "unknown_token"
  | "unsupported_token"
  | "wrong_network"
  | "unsupported_network"
  | "invalid_address"
  | "blocked"
  | "amount"
  | "malformed";

/** A payment code that was recognised and must not be paid. Final: never rebuild it as a manual transfer. */
export interface RefusedQR {
  type: "refused";
  refused: true;
  reason: RefusalReason;
  /** Short English explanation for the user. */
  message: string;
  /** The service, network or coin the refusal is about, when known (e.g. "BitPay", "TRON", "USDT"). */
  name?: string;
  raw: string;
}

export type QRResult = ParsedQR | RefusedQR;

export function isRefused(r: QRResult | null): r is RefusedQR {
  return r !== null && r.type === "refused";
}

const FINAL = "This refusal is final: do not rebuild the payment by hand.";

const MESSAGES: Record<RefusalReason, (name?: string) => string> = {
  special: (n) =>
    `This code belongs to ${n ?? "a payment service"} and has its own checkout steps. Pay it there, not as a plain transfer.`,
  contract_call: () => "This code asks for a contract call or a signed transaction, not a plain token transfer.",
  reference: () => "This code carries a payment reference that a plain transfer would lose.",
  memo: () => "This code needs a memo that this payment route cannot deliver exactly.",
  unknown_token: () => "The token in this code is not a recognised asset (unknown contract, mint or issuer).",
  unsupported_token: (n) => `${n ?? "This token"} cannot be paid out. Supported payouts are USDC, and EURC or USDT0 where listed.`,
  wrong_network: () => "The token or address in this code does not belong to the network it names.",
  unsupported_network: (n) => `${n ?? "This network"} is not supported.`,
  invalid_address: () => "The recipient address is not valid for its network.",
  blocked: () => "The recipient is a token contract or another reserved address that cannot receive a payout.",
  amount: () => "The amount is malformed, has more than 6 decimals, or is outside 0.01 to 10,000.",
  malformed: () => "The code is malformed or has unexpected or repeated parameters.",
};

type Refusal = { reason: RefusalReason; name?: string };
const refuse = (reason: RefusalReason, name?: string): Refusal => ({ reason, ...(name ? { name } : {}) });
const isRefusal = (v: unknown): v is Refusal => typeof v === "object" && v !== null && "reason" in v;

function toResult(r: Refusal, raw: string): RefusedQR {
  return {
    type: "refused",
    refused: true,
    reason: r.reason,
    message: `${MESSAGES[r.reason](r.name)} ${FINAL}`,
    ...(r.name ? { name: r.name } : {}),
    raw,
  };
}

// ---------------------------------------------------------------- tables

const EVM_CHAIN_IDS = new Set(
  Object.entries(CHAINS)
    .filter(([, c]) => c.type === "evm")
    .map(([id]) => Number(id))
);

interface PayoutAsset {
  symbol: TokenSymbol;
  chainId: number;
  decimals: number;
}

/** Payout tokens by EVM contract (lowercase): USDC on every EVM network, EURC on Base. */
const EVM_PAYOUT = new Map<string, PayoutAsset>();
/** Stellar payout assets by code: USDC, EURC, USDT0 with their only accepted issuer. */
const STELLAR_PAYOUT = new Map<string, { issuer: string; decimals: number; symbol: TokenSymbol }>();
for (const [symbol, byChain] of Object.entries(PAYOUT_TOKENS) as Array<[TokenSymbol, Record<number, { address: string; decimals: number }>]>) {
  for (const [id, info] of Object.entries(byChain)) {
    const chainId = Number(id);
    if (EVM_CHAIN_IDS.has(chainId)) EVM_PAYOUT.set(info.address.toLowerCase(), { symbol, chainId, decimals: info.decimals });
    if (chainId === 1500) {
      const [code, issuer] = info.address.split(":");
      STELLAR_PAYOUT.set(code, { issuer, decimals: info.decimals, symbol });
    }
  }
}

/** Known EVM token contracts that are not payout tokens (USDT): named in the refusal. */
const EVM_USDT = new Map<string, number>(
  Object.entries(PAYIN_TOKENS.USDT)
    .filter(([id]) => EVM_CHAIN_IDS.has(Number(id)))
    .map(([id, info]) => [info.address.toLowerCase(), Number(id)])
);

const SOLANA_USDC = PAYOUT_TOKENS.USDC[900].address;
const SOLANA_USDT = PAYIN_TOKENS.USDT[900].address;

/** Every token contract, mint and issuer we know: never a recipient. */
const RESERVED_EVM = new Set<string>([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
]);
const RESERVED_SOLANA = new Set<string>([
  "11111111111111111111111111111111",
  "1nc1nerator11111111111111111111111111111111",
]);
const RESERVED_STELLAR = new Set<string>();
for (const byChain of Object.values(PAYIN_TOKENS)) {
  for (const [id, info] of Object.entries(byChain)) {
    const chainId = Number(id);
    if (EVM_CHAIN_IDS.has(chainId)) RESERVED_EVM.add(info.address.toLowerCase());
    else if (chainId === 900) RESERVED_SOLANA.add(info.address);
    else if (chainId === 1500) RESERVED_STELLAR.add(info.address.split(":")[1]);
  }
}

// ---------------------------------------------------------------- amounts

// uint256 has at most 78 decimal digits; anything longer is not a valid amount.
// The digit count is a cheap guard before expanding; MAX_UINT256 is the exact limit.
const MAX_UINT256_DIGITS = 78;
const MAX_UINT256 = 2n ** 256n - 1n;

/** Payment limits in micro units, the same as create-payment (0.01 to 10,000). */
const MIN_MICROS = 10_000n;
const MAX_MICROS = 10_000_000_000n;

/**
 * Convert an EIP-681 base-unit amount ("1000000", "1e18", "2.014e18") to a
 * decimal string in whole tokens, exactly. Returns undefined if the value is
 * malformed, larger than a uint256, or does not resolve to a whole number of
 * base units.
 */
export function formatBaseUnits(raw: string, decimals: number): string | undefined {
  const match = raw.match(/^(\d+)(?:\.(\d+))?(?:[eE]\+?(\d+))?$/);
  if (!match) return undefined;
  const [, intPart, rawFracPart = "", expPart = "0"] = match;
  const fracPart = rawFracPart.replace(/0+$/, ""); // "1000000.0" is still whole
  const exponent = Number(expPart);
  // Bound the expansion before padding: untrusted input like "1e999999999"
  // must not allocate a huge string.
  const significantIntDigits = intPart.replace(/^0+/, "").length;
  if (exponent > MAX_UINT256_DIGITS || significantIntDigits + exponent > MAX_UINT256_DIGITS) {
    return undefined;
  }
  if (fracPart.length > exponent) return undefined; // fractional base units
  const units = BigInt(intPart + fracPart.padEnd(exponent, "0"));
  if (units > MAX_UINT256) return undefined;
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const fraction = (units % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** Plain decimal with at most 6 decimals (after trailing zeros), inside the payment limits; null otherwise. */
export function readAmount(raw: string): string | null {
  const m = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(raw);
  if (!m) return null;
  const frac = (m[2] ?? "").replace(/0+$/, "");
  if (frac.length > 6) return null;
  const int = m[1].replace(/^0+(?=\d)/, "");
  const micros = BigInt(int) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (micros < MIN_MICROS || micros > MAX_MICROS) return null;
  return frac ? `${int}.${frac}` : int;
}

// ---------------------------------------------------------------- addresses

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const MASK64 = (1n << 64n) - 1n;
const rotl = (v: bigint, n: number) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK64);

/** Keccak-256 (the Ethereum variant, not NIST SHA3-256). Small inputs only; used for EIP-55 checksums. */
export function keccak256(data: Uint8Array): Uint8Array {
  const rate = 136;
  const padded = new Uint8Array(Math.floor(data.length / rate + 1) * rate);
  padded.set(data);
  padded[data.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s: bigint[] = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + b]);
      s[i] ^= lane;
    }
    for (let round = 0; round < 24; round++) {
      const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
      }
      const b: bigint[] = new Array(25);
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], KECCAK_ROT[x + 5 * y]);
      }
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 25; y += 5) s[x + y] = b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK64 & b[((x + 2) % 5) + y]);
      }
      s[0] ^= KECCAK_RC[round];
    }
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = Number((s[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn);
  return out;
}

/** EIP-55 checksum form of a 0x address. */
export function toChecksumAddress(address: string): string {
  const lower = address.slice(2).toLowerCase();
  const hash = keccak256(new TextEncoder().encode(lower));
  let out = "0x";
  for (let i = 0; i < 40; i++) {
    const nibble = (hash[i >> 1] >> (i % 2 === 0 ? 4 : 0)) & 0x0f;
    out += nibble >= 8 ? lower[i].toUpperCase() : lower[i];
  }
  return out;
}

/** All lowercase is kept, all uppercase becomes the checksum form, mixed case must be a valid EIP-55 checksum. */
function canonicalEvm(address: string): string | null {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const body = address.slice(2);
  if (body === body.toLowerCase()) return address;
  if (body === body.toUpperCase()) return toChecksumAddress(address);
  return toChecksumAddress(address) === address ? address : null;
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58Decode(s: string): Uint8Array | null {
  const bytes: number[] = [];
  for (const ch of s) {
    let carry = B58.indexOf(ch);
    if (carry < 0) return null;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of s) {
    if (ch !== "1") break;
    bytes.push(0);
  }
  return Uint8Array.from(bytes.reverse());
}

const ED_P = 2n ** 255n - 19n;
const ED_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
function modPow(b: bigint, e: bigint): bigint {
  let r = 1n;
  b %= ED_P;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % ED_P;
    b = (b * b) % ED_P;
    e >>= 1n;
  }
  return r;
}

/** A Solana wallet: base58 of exactly 32 bytes that is a point on the ed25519 curve. */
export function isValidSolanaAddress(address: string): boolean {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return false;
  const bytes = base58Decode(address);
  if (!bytes || bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(bytes[i]);
  const sign = y >> 255n;
  y &= (1n << 255n) - 1n;
  if (y >= ED_P) return false;
  const y2 = (y * y) % ED_P;
  const u = (y2 - 1n + ED_P) % ED_P;
  const v = (ED_D * y2 + 1n) % ED_P;
  const x2 = (u * modPow(v, ED_P - 2n)) % ED_P;
  let x = modPow(x2, (ED_P + 3n) / 8n);
  if ((x * x) % ED_P !== x2) x = (x * ED_SQRT_M1) % ED_P;
  if ((x * x) % ED_P !== x2) return false;
  return !(x === 0n && sign === 1n);
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** A Stellar StrKey of the given version byte (G account: 6 << 3, C contract: 2 << 3) with a valid checksum. */
function isValidStrKey(address: string, version: number): boolean {
  if (!/^[A-Z2-7]{56}$/.test(address)) return false;
  const bytes = new Uint8Array(35);
  let acc = 0;
  let bits = 0;
  let n = 0;
  for (const ch of address) {
    acc = (acc << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[n++] = (acc >> bits) & 0xff;
    }
  }
  if (bytes[0] !== version) return false;
  let crc = 0;
  for (let i = 0; i < 33; i++) {
    crc ^= bytes[i] << 8;
    for (let k = 0; k < 8; k++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return bytes[33] === (crc & 0xff) && bytes[34] === crc >> 8;
}

type Family = "evm" | "solana" | "stellar";

/** The recipient in canonical form, or why it is refused. */
function checkRecipient(family: Family, raw: string): string | Refusal {
  if (family === "evm") {
    const a = canonicalEvm(raw);
    if (!a) return refuse("invalid_address");
    return RESERVED_EVM.has(a.toLowerCase()) ? refuse("blocked") : a;
  }
  if (family === "solana") {
    if (!isValidSolanaAddress(raw)) return refuse("invalid_address");
    return RESERVED_SOLANA.has(raw) ? refuse("blocked") : raw;
  }
  if (!isValidStrKey(raw, 6 << 3) && !isValidStrKey(raw, 2 << 3)) return refuse("invalid_address");
  return RESERVED_STELLAR.has(raw) ? refuse("blocked") : raw;
}

const familyOf = (chainId: number): Family => (chainId === 900 ? "solana" : chainId === 1500 ? "stellar" : "evm");

/** Recipient and amount checks shared by every accepted code. */
function finish(chainId: number, address: string, amount: string | undefined): { address: string; tokenAmount?: string } | Refusal {
  const a = checkRecipient(familyOf(chainId), address);
  if (isRefusal(a)) return a;
  if (amount === undefined) return { address: a };
  const m = readAmount(amount);
  return m ? { address: a, tokenAmount: m } : refuse("amount");
}

// ---------------------------------------------------------------- payment URIs

/** Query parameters, or null when one appears twice or does not decode (a repeated parameter is ambiguous). */
function params(query: string): Map<string, string> | null {
  const out = new Map<string, string>();
  if (!query) return out;
  for (const part of query.split("&")) {
    const i = part.indexOf("=");
    if (i <= 0) return null;
    let k: string;
    let v: string;
    try {
      k = decodeURIComponent(part.slice(0, i));
      v = decodeURIComponent(part.slice(i + 1));
    } catch {
      return null;
    }
    if (out.has(k)) return null;
    out.set(k, v);
  }
  return out;
}
const onlyKeys = (p: Map<string, string>, allowed: readonly string[]) => [...p.keys()].every((k) => allowed.includes(k));

const NATIVE_NAME: Record<number, string> = { 56: "BNB", 137: "POL", 999: "HYPE" };

function parseEIP681(rest: string, raw: string): ParsedQR | Refusal {
  const m = /^(?:pay-)?(0x[0-9a-fA-F]{40})(?:@(\d{1,10}))?(?:\/([A-Za-z_]\w{0,63}))?(?:\?(.*))?$/.exec(rest);
  if (!m) return refuse("malformed");
  const [, target, chainStr, fn, query = ""] = m;
  const p = params(query);
  if (!p) return refuse("malformed");
  if (fn && fn !== "transfer") return refuse("contract_call");
  const chainId = chainStr === undefined ? undefined : Number(chainStr);
  if (chainId !== undefined && !EVM_CHAIN_IDS.has(chainId)) return refuse("unsupported_network");

  if (!fn) {
    // No function: a transfer of the network's own coin. Any other parameter would be call data.
    if (!onlyKeys(p, ["value", "amount", "gas", "gasLimit", "gasPrice"])) return refuse("contract_call");
    if (p.has("value") || p.has("amount")) return refuse("unsupported_token", NATIVE_NAME[chainId ?? 1] ?? "ETH");
    // An address without value names no coin: read it like a plain address, network open unless named.
    if (EVM_PAYOUT.has(target.toLowerCase()) || EVM_USDT.has(target.toLowerCase())) return refuse("malformed");
    const a = chainId === undefined ? checkRecipient("evm", target) : finish(chainId, target, undefined);
    if (isRefusal(a)) return a;
    return { type: "eip681", address: typeof a === "string" ? a : a.address, ...(chainId ? { chainId } : {}), raw };
  }

  if (!onlyKeys(p, ["address", "uint256", "gas", "gasLimit", "gasPrice", "value"])) return refuse("contract_call");
  if (p.has("value") && !/^0+$/.test(p.get("value")!)) return refuse("contract_call");
  const contract = target.toLowerCase();
  const usdtChain = EVM_USDT.get(contract);
  if (usdtChain !== undefined) return chainId !== undefined && chainId !== usdtChain ? refuse("wrong_network") : refuse("unsupported_token", "USDT");
  const token = EVM_PAYOUT.get(contract);
  if (!token) return refuse("unknown_token");
  if (chainId !== undefined && chainId !== token.chainId) return refuse("wrong_network");
  const to = p.get("address");
  if (!to) return refuse("malformed");
  const rawAmount = p.get("uint256");
  let amount: string | undefined;
  if (rawAmount !== undefined) {
    amount = formatBaseUnits(rawAmount, token.decimals);
    if (amount === undefined) return refuse("amount");
  }
  const r = finish(token.chainId, to, amount);
  if (isRefusal(r)) return r;
  return {
    type: "eip681",
    address: r.address,
    chainId: token.chainId,
    token: token.symbol,
    tokenAddress: target,
    ...(rawAmount !== undefined ? { amount: rawAmount, decimals: token.decimals, tokenAmount: r.tokenAmount } : {}),
    raw,
  };
}

function parseSolanaPay(rest: string, raw: string): ParsedQR | Refusal {
  // A transaction request (solana:https://...) asks the wallet to sign whatever the server returns.
  if (/^https?(?::|%3a)/i.test(rest)) return refuse("special", "Solana Pay");
  const m = /^([1-9A-HJ-NP-Za-km-z]{32,44})(?:\?(.*))?$/.exec(rest);
  if (!m) return refuse("malformed");
  const query = m[2] ?? "";
  // `reference` may legally repeat; its presence alone decides.
  if (/(?:^|&)reference=/i.test(query)) return refuse("reference");
  const p = params(query);
  if (!p) return refuse("malformed");
  if (p.has("memo")) return refuse("memo");
  if (!onlyKeys(p, ["amount", "spl-token", "label", "message"])) return refuse("malformed");
  const mint = p.get("spl-token");
  // Without spl-token the code asks for SOL, with or without an amount.
  if (mint === undefined) return refuse("unsupported_token", "SOL");
  if (mint !== undefined && mint === SOLANA_USDT) return refuse("unsupported_token", "USDT");
  if (mint !== undefined && mint !== SOLANA_USDC) return refuse("unknown_token");
  const amount = p.get("amount");
  const r = finish(900, m[1], amount);
  if (isRefusal(r)) return r;
  return {
    type: "solana-pay",
    address: r.address,
    chainId: 900,
    token: "USDC",
    tokenAddress: mint,
    ...(amount !== undefined ? { amount, tokenAmount: r.tokenAmount } : {}),
    ...(p.has("label") ? { label: p.get("label") } : {}),
    ...(p.has("message") ? { message: p.get("message") } : {}),
    raw,
  };
}

/** Stellar text memo: 1 to 28 bytes, printable, no control or direction characters. */
export function validMemo(memo: string): boolean {
  return new TextEncoder().encode(memo).length <= 28 && /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(memo) && memo.trim() === memo;
}

const STELLAR_PUBLIC = "Public Global Stellar Network ; September 2015";

function parseStellarURI(rest: string, raw: string): ParsedQR | Refusal {
  if (/^tx\?/i.test(rest)) return refuse("contract_call");
  const m = /^pay\?(.*)$/.exec(rest);
  const p = m && params(m[1]);
  if (!p) return refuse("malformed");
  // A callback or a signed request must go back to the requesting service; a plain transfer would lose it.
  if (p.has("callback") || p.has("signature") || p.has("origin_domain")) return refuse("special", "Stellar");
  if (p.has("network_passphrase") && p.get("network_passphrase") !== STELLAR_PUBLIC) return refuse("unsupported_network");
  if (!onlyKeys(p, ["destination", "amount", "asset_code", "asset_issuer", "memo", "memo_type", "msg", "network_passphrase"])) {
    return refuse("malformed");
  }
  const to = p.get("destination");
  if (!to) return refuse("malformed");
  const code = p.get("asset_code");
  if (code === undefined) return refuse("unsupported_token", "XLM");
  const asset = STELLAR_PAYOUT.get(code);
  if (!asset) {
    return /^[A-Za-z0-9]{1,12}$/.test(code) && !p.has("asset_issuer") ? refuse("unsupported_token", code) : refuse("unknown_token");
  }
  if (p.get("asset_issuer") !== asset.issuer) return refuse("unknown_token");
  const memo = p.get("memo");
  if (memo !== undefined && ((p.get("memo_type") ?? "MEMO_TEXT") !== "MEMO_TEXT" || !validMemo(memo))) return refuse("memo");
  if (memo === undefined && p.has("memo_type")) return refuse("memo");
  const amount = p.get("amount");
  const r = finish(1500, to, amount);
  if (isRefusal(r)) return r;
  return {
    type: "stellar-uri",
    address: r.address,
    chainId: 1500,
    token: asset.symbol,
    tokenAddress: `${code}:${asset.issuer}`,
    ...(amount !== undefined ? { amount, decimals: asset.decimals, tokenAmount: r.tokenAmount } : {}),
    ...(memo !== undefined ? { memo } : {}),
    ...(p.has("msg") ? { message: p.get("msg") } : {}),
    raw,
  };
}

/** Schemes of codes that are recognised but are not a supported stablecoin transfer. */
const OTHER_SCHEMES: Record<string, Refusal> = {
  bitcoin: refuse("unsupported_network", "Bitcoin"),
  lightning: refuse("unsupported_network", "Lightning"),
  litecoin: refuse("unsupported_network", "Litecoin"),
  dogecoin: refuse("unsupported_network", "Dogecoin"),
  bitcoincash: refuse("unsupported_network", "Bitcoin Cash"),
  monero: refuse("unsupported_network", "Monero"),
  zcash: refuse("unsupported_network", "Zcash"),
  tron: refuse("unsupported_network", "TRON"),
  ton: refuse("unsupported_network", "TON"),
  bitpay: refuse("special", "BitPay"),
  wc: refuse("special", "WalletConnect"),
};

/** One payment URI. Never null: a URI that is not a supported transfer is refused with its reason. */
function parseUri(uri: string): ParsedQR | Refusal {
  const i = uri.indexOf(":");
  const scheme = uri.slice(0, i).toLowerCase();
  const rest = uri.slice(i + 1);
  // A code of a payment service (?r=https://bitpay.com/i/...) is that service's invoice, not an address.
  if (/[?&]r=https?(?::|%3a)/i.test(rest)) return refuse("special", /bitpay/i.test(rest) ? "BitPay" : "BIP70");
  if (scheme === "ethereum") return parseEIP681(rest, uri);
  if (scheme === "solana") return parseSolanaPay(rest, uri);
  if (scheme === "web+stellar") return parseStellarURI(rest, uri);
  return OTHER_SCHEMES[scheme] ?? refuse("malformed");
}

/** Hosts whose payment pages keep their own steps (identity checks included); never turned into a transfer. */
const SPECIAL_HOSTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?:^|\.)bitpay\.com$/i, "BitPay"],
  [/(?:^|\.)(?:pay|app)\.binance\.com$/i, "Binance Pay"],
];

function specialLink(text: string): Refusal | null {
  try {
    const host = new URL(text).hostname;
    const hit = SPECIAL_HOSTS.find(([re]) => re.test(host));
    return hit ? refuse("special", hit[1]) : null;
  } catch {
    return null;
  }
}

function parsePlainAddress(text: string): ParsedQR | Refusal | null {
  let family: Family;
  let chainId: number | undefined;
  if (/^0x[0-9a-fA-F]{40}$/.test(text)) family = "evm";
  else if (/^[GC][A-Z2-7]{55}$/.test(text)) [family, chainId] = ["stellar", 1500];
  else if (/^M[A-Z2-7]{68}$/.test(text)) return refuse("invalid_address");
  else if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(text)) return refuse("unsupported_network", "TRON");
  else if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) [family, chainId] = ["solana", 900];
  else return null;
  const a = checkRecipient(family, text);
  if (isRefusal(a)) return a;
  // The network of an EVM address is never guessed.
  return { type: "plain-address", address: a, ...(chainId ? { chainId } : {}), raw: text };
}

const URI_SCHEME = new RegExp(`^(ethereum|solana|web\\+stellar|${Object.keys(OTHER_SCHEMES).join("|")}):`, "i");

/**
 * Parse QR content. Returns the payment fields, an explicit refusal (`type: "refused"`)
 * for a recognised code that must not be paid, or null when the content is not a payment
 * code or address at all.
 */
export function parseQR(content: string): QRResult | null {
  const trimmed = content.trim();
  if (!trimmed) return null;
  let r: ParsedQR | Refusal | null;
  if (URI_SCHEME.test(trimmed)) r = parseUri(trimmed);
  else if (/^https?:\/\//i.test(trimmed)) r = specialLink(trimmed);
  else r = parsePlainAddress(trimmed);
  if (r === null) return null;
  return isRefusal(r) ? toResult(r, trimmed) : r;
}

// CLI entry point
if (import.meta.url === `file://${process.argv[1]}`) {
  const input = process.argv.slice(2).join(" ").trim();
  if (!input) {
    console.error("Usage: node parse-qr.js <qr_content>");
    process.exit(1);
  }

  const result = parseQR(input);
  if (result && result.type === "refused") {
    // A recognised code that must not be paid: printed on stdout, exit code 2.
    console.log(JSON.stringify(result, null, 2));
    process.exit(2);
  } else if (result) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.error(
      JSON.stringify({
        error: "Not a supported payment code or address. Do not build a payment from it by hand.",
        raw: input,
      })
    );
    process.exit(1);
  }
}

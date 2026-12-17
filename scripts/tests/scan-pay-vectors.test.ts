import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { parseQR, type QRResult } from "../src/parse-qr.js";

/**
 * Shared payment code vectors, copied unchanged from the hosted chat backend's
 * parser. This skill must give the same answer for every vector: the same
 * acceptance with the same network, recipient, amount and memo, or the same
 * refusal reason. Where the skill legitimately supports more than the backend,
 * the difference is listed in SKILL_DIFFERENCES below; the vector file itself is
 * never edited.
 */
interface Vector {
  name: string;
  uri: string;
  draft?: { n?: string; a?: string; m?: string; e?: string };
  refuse?: string;
}

const vectors: Vector[] = JSON.parse(readFileSync(resolve(import.meta.dirname, "vectors.json"), "utf-8"));

/** The backend's draft shape, read from the skill's output. */
function asDraft(r: QRResult) {
  if (r.type === "refused") return { refuse: r.reason };
  return {
    draft: {
      ...(r.chainId !== undefined ? { n: String(r.chainId) } : {}),
      a: r.address,
      ...(r.tokenAmount !== undefined ? { m: r.tokenAmount } : {}),
      ...(r.memo !== undefined ? { e: r.memo } : {}),
    },
  };
}

/** Vector names where the skill's answer differs on purpose. Must stay empty unless explained. */
const VECTOR_EXCEPTIONS: Record<string, { expected: object; why: string }> = {};

describe("shared payment code vectors", () => {
  it("covers every vector", () => {
    expect(vectors.length).toBeGreaterThanOrEqual(40);
    for (const name of Object.keys(VECTOR_EXCEPTIONS)) expect(vectors.some((v) => v.name === name)).toBe(true);
  });

  for (const v of vectors) {
    it(v.name, () => {
      const r = parseQR(v.uri);
      expect(r).not.toBeNull();
      const got = asDraft(r!);
      const exception = VECTOR_EXCEPTIONS[v.name];
      if (exception) expect(got).toEqual(exception.expected);
      else if (v.refuse) expect(got).toEqual({ refuse: v.refuse });
      else expect(got).toEqual({ draft: v.draft });
    });
  }
});

const EVM = "0x1111111111111111111111111111111111111111";
const SOL = "AKnL4NNf3DGWZJS6cPknBuEGnVsV4A4m5tgebLHaRSZ9";
const XLM = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const XLM_C = "CAAQEAYEAUDAOCAJBIFQYDIOB4IBCEQTCQKRMFYYDENBWHA5DYPSBFLM";
const BASE_EURC = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
const EURC_ISSUER = "GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2";
const USDT0_ISSUER = "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q";

/**
 * Every place where the skill accepts what the backend refuses (or answers
 * differently), with the backend's answer. Each entry is a real payout route
 * that the skill already documents.
 */
const SKILL_DIFFERENCES: Array<{ name: string; uri: string; skill: object; backend: string; why: string }> = [
  {
    name: "EIP-681 EURC on Base",
    uri: `ethereum:${BASE_EURC}@8453/transfer?address=${EVM}&uint256=2500000`,
    skill: { draft: { n: "8453", a: EVM, m: "2.5" } },
    backend: "unknown_token",
    why: "EURC payout on Base is a documented skill route; the chat backend reads USDC only.",
  },
  {
    name: "SEP-7 EURC",
    uri: `web+stellar:pay?destination=${XLM}&amount=3&asset_code=EURC&asset_issuer=${EURC_ISSUER}`,
    skill: { draft: { n: "1500", a: XLM, m: "3" } },
    backend: "unknown_token",
    why: "EURC payout on Stellar is a documented skill route.",
  },
  {
    name: "SEP-7 USDT0",
    uri: `web+stellar:pay?destination=${XLM}&amount=3&asset_code=USDT0&asset_issuer=${USDT0_ISSUER}`,
    skill: { draft: { n: "1500", a: XLM, m: "3" } },
    backend: "unknown_token",
    why: "Stellar USDT0 payout (beta) is a documented skill route.",
  },
  {
    name: "SEP-7 EURC without issuer",
    uri: `web+stellar:pay?destination=${XLM}&amount=3&asset_code=EURC`,
    skill: { refuse: "unknown_token" },
    backend: "unsupported_token",
    why: "EURC is a skill payout asset, so a missing issuer makes the asset unverifiable rather than unsupported.",
  },
  {
    name: "SEP-7 USDC to a Stellar C address",
    uri: `web+stellar:pay?destination=${XLM_C}&amount=3&asset_code=USDC&asset_issuer=GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`,
    skill: { draft: { n: "1500", a: XLM_C, m: "3" } },
    backend: "invalid_address",
    why: "The skill documents Stellar C (contract) recipients; the chat backend accepts G accounts only.",
  },
];

describe("documented differences from the backend vectors", () => {
  for (const d of SKILL_DIFFERENCES) {
    it(`${d.name}: skill ${JSON.stringify(d.skill)}, backend ${d.backend}`, () => {
      const r = parseQR(d.uri);
      expect(r).not.toBeNull();
      expect(asDraft(r!)).toEqual(d.skill);
    });
  }
});

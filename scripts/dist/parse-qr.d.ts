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
export type RefusalReason = "special" | "contract_call" | "reference" | "memo" | "unknown_token" | "unsupported_token" | "wrong_network" | "unsupported_network" | "invalid_address" | "blocked" | "amount" | "malformed";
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
export declare function isRefused(r: QRResult | null): r is RefusedQR;
/**
 * Convert an EIP-681 base-unit amount ("1000000", "1e18", "2.014e18") to a
 * decimal string in whole tokens, exactly. Returns undefined if the value is
 * malformed, larger than a uint256, or does not resolve to a whole number of
 * base units.
 */
export declare function formatBaseUnits(raw: string, decimals: number): string | undefined;
/** Plain decimal with at most 6 decimals (after trailing zeros), inside the payment limits; null otherwise. */
export declare function readAmount(raw: string): string | null;
/** Keccak-256 (the Ethereum variant, not NIST SHA3-256). Small inputs only; used for EIP-55 checksums. */
export declare function keccak256(data: Uint8Array): Uint8Array;
/** EIP-55 checksum form of a 0x address. */
export declare function toChecksumAddress(address: string): string;
/** A Solana wallet: base58 of exactly 32 bytes that is a point on the ed25519 curve. */
export declare function isValidSolanaAddress(address: string): boolean;
/** Stellar text memo: 1 to 28 bytes, printable, no control or direction characters. */
export declare function validMemo(memo: string): boolean;
/**
 * Parse QR content. Returns the payment fields, an explicit refusal (`type: "refused"`)
 * for a recognised code that must not be paid, or null when the content is not a payment
 * code or address at all.
 */
export declare function parseQR(content: string): QRResult | null;

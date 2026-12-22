/**
 * UUIDv7 id generation (stage 3a item 1: "IDs are UUIDv7 or ULID text").
 *
 * UUIDv7 is time-ordered (the first 48 bits are Unix epoch milliseconds), so
 * ids sort by creation time and new inserts land at the end of a B-tree —
 * both properties the chats/messages tables want. Pure JS, no Node types
 * (decision 008): the clock is injected for tests.
 */

/** The 8-4-4-4-12 hexadecimal layout of a UUID. */
type Uuid = string;

/** Options for {@link newUuidv7}. */
export interface Uuidv7Options {
  /** Current time in epoch milliseconds. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /**
   * Random source for the random bits. Injected in tests; defaults to
   * `Math.random` (the core cannot import node:crypto — decision 008).
   */
  random?: () => number;
}

/**
 * Create a UUIDv7 string. The layout is the RFC 9562 one:
 * - 48 bits: Unix timestamp in milliseconds (big-endian)
 * - 4 bits: version (7)
 * - 12 bits: random (rand_a)
 * - 2 bits: variant (10)
 * - 62 bits: random (rand_b)
 */
export function newUuidv7(options: Uuidv7Options = {}): Uuid {
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const ms = Math.trunc(now());

  // 48-bit timestamp, big-endian, as 12 hex digits.
  const time = ms.toString(16).padStart(12, '0').slice(-12);

  // rand_a: 12 random bits -> 3 hex digits.
  const randA = randomInt(random, 12);
  // rand_b: 62 random bits -> 15 hex digits + 2 bits (the top 2 bits of the
  // first digit are the variant, set below).
  const randB = randomInt(random, 62);

  const randBHex = randB.toString(16).padStart(15, '0').slice(-15);
  // The variant: the first hex digit of rand_b gets its top 2 bits = 10b,
  // i.e. the digit is 0x8 | (digit & 0x7) -> values 8..b.
  const lastDigit = randBHex.charCodeAt(14) - 96; // hex digit value 0..15
  const variantDigit = (8 + (lastDigit & 0x7)).toString(16);
  const randBFinal = randBHex.slice(0, 14) + variantDigit;

  return [
    time.slice(0, 8),
    time.slice(8, 12),
    `7${randA.toString(16).padStart(3, '0')}`,
    `${variantDigit}${randBFinal.slice(1, 4)}`,
    randBFinal.slice(4),
  ].join('-');
}

/** A random integer in [0, 2^bits). */
function randomInt(random: () => number, bits: number): number {
  // Math.random() is [0, 1); scale to the bit count. For bits <= 53 this is
  // exact; UUIDv7 needs at most 62 bits, so build it from two draws.
  if (bits <= 31) {
    return Math.floor(random() * 2 ** bits);
  }
  const high = Math.floor(random() * 2 ** (bits - 31));
  const low = Math.floor(random() * 2 ** 31);
  return high * 2 ** 31 + low;
}

/**
 * Is `value` a well-formed UUIDv7 (version nibble 7, variant 10xx)?
 * Used to validate ids read back from storage.
 */
export function isUuidv7(value: string): boolean {
  const match =
    /^([0-9a-f]{8})-([0-9a-f]{4})-7([0-9a-f]{3})-([89ab][0-9a-f]{3})-([0-9a-f]{12})$/.exec(value);
  return match !== null;
}

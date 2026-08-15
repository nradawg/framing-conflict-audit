/**
 * Reading a Content-Length value, and proving that the lenient ways of reading
 * it disagree.
 *
 * The grammar is one or more ASCII digits. That is the whole grammar. Every
 * convenient way to turn a string into a number in JavaScript accepts strictly
 * more than that, and the extra things they accept are not the same extra
 * things, so the failure is never a thrown error. It is two processes agreeing
 * that the value parsed and disagreeing about what it parsed to:
 *
 *   value      Number(v)   parseInt(v,10)   digits until a non digit   this module
 *   "42abc"    NaN         42               42                         refused
 *   "0x2A"     42          0                0                          refused
 *   "+42"      42          42               no digits                  refused
 *   ""         0           NaN              no digits                  refused
 *   " 42"      42          42               no digits                  refused
 *   "4.2e1"    42          4                4                          refused
 *
 * Three of those rows produce two different non zero byte counts from one
 * value, and the empty row is the quietest of the lot: an empty Content-Length
 * becomes a zero length body under numeric coercion, which is a perfectly
 * ordinary looking request whose body is still sitting on the connection.
 *
 * Dropping the radix does not help either, it just moves the disagreement:
 * parseInt("0x2A") with no radix argument still infers hexadecimal and answers
 * 42, so the same codebase gives two answers depending on whether somebody
 * remembered the second argument.
 *
 * `lengthReadings` computes that table for a specific value so the refusal can
 * name the byte counts involved instead of asserting that a conflict exists.
 */

import type { FramingReading } from './errors.js';

const MAX_EXACT = BigInt(Number.MAX_SAFE_INTEGER);

/** Whether the value is one or more ASCII digits and nothing else. */
export function isDigitRun(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return false;
  }
  return true;
}

export type StrictLength =
  | { readonly kind: 'ok'; readonly bytes: number }
  | { readonly kind: 'malformed' }
  /** Digits only, but too large to hold exactly as a JavaScript number. */
  | { readonly kind: 'overflow' };

/**
 * Parse one element of a Content-Length value under the actual grammar.
 *
 * The overflow case is separate from the malformed case because it is a
 * different failure with a different fix. Leading zeros are accepted: the
 * grammar allows them and every parser that reads digits gets the same number
 * from them, so they create no divergence and refusing them would reject
 * traffic that is not ambiguous.
 */
export function strictLength(value: string): StrictLength {
  if (!isDigitRun(value)) return { kind: 'malformed' };
  // Compare as a BigInt rather than converting and checking the result. Number
  // rounds silently, so 9007199254740993 becomes 9007199254740992 and the
  // check against MAX_SAFE_INTEGER passes on the rounded value.
  if (BigInt(value) > MAX_EXACT) return { kind: 'overflow' };
  return { kind: 'ok', bytes: Number(value) };
}

/** Digits from the start of the value, stopping at the first character that is not one. */
function digitPrefix(value: string): number | null {
  let end = 0;
  while (end < value.length) {
    const code = value.charCodeAt(end);
    if (code < 0x30 || code > 0x39) break;
    end += 1;
  }
  if (end === 0) return null;
  const prefix = value.slice(0, end);
  if (BigInt(prefix) > MAX_EXACT) return null;
  return Number(prefix);
}

function describeBytes(bytes: number | null, fallback: string): string {
  return bytes === null ? fallback : `frames a body of ${bytes} bytes`;
}

/**
 * Compute what the common lenient readings make of this value.
 *
 * Only the readings that actually apply are returned, so a value that every
 * lenient rule reads identically produces a short list and a value crafted to
 * split them produces a long one. The strict reading is included last so the
 * message can say plainly that this module refuses where the others guess.
 */
export function lengthReadings(value: string): FramingReading[] {
  const readings: FramingReading[] = [];

  const coerced = Number(value);
  const coercedOk = Number.isFinite(coerced) && Number.isInteger(coerced) && coerced >= 0;
  readings.push({
    parser: 'a parser that coerces the value numerically, the behaviour of Number(value) and of most JSON tolerant clients,',
    bytes: coercedOk ? coerced : null,
    note: coercedOk
      ? value.length === 0
        ? 'reads the empty value as the number zero and frames a body of 0 bytes'
        : describeBytes(coerced, '')
      : `produces ${Number.isNaN(coerced) ? 'NaN' : String(coerced)}, which compares false against every ` +
        `length check and so is usually treated as no length at all`,
  });

  const scanned = digitPrefix(value);
  readings.push({
    parser: 'a parser that reads digits and stops at the first character that is not one, the classic hand written scanner,',
    bytes: scanned,
    note: scanned === null ? 'finds no leading digits and reports no length' : describeBytes(scanned, ''),
  });

  const viaParseInt = parseInt(value, 10);
  const parseIntOk = Number.isFinite(viaParseInt) && viaParseInt >= 0;
  readings.push({
    parser: 'a parser built on parseInt, which skips leading whitespace, accepts a sign, and ignores everything after the digits,',
    bytes: parseIntOk ? viaParseInt : null,
    note: parseIntOk ? describeBytes(viaParseInt, '') : 'produces NaN and reports no length',
  });

  const strict = strictLength(value);
  readings.push({
    parser: 'a parser that requires the actual grammar of one or more digits, which is what this module does,',
    bytes: strict.kind === 'ok' ? strict.bytes : null,
    note:
      strict.kind === 'ok'
        ? describeBytes(strict.bytes, '')
        : strict.kind === 'overflow'
          ? 'refuses the value because it cannot be represented exactly'
          : 'refuses the message',
  });

  return dedupe(readings);
}

/**
 * Drop readings that agree with an earlier one about the byte count, so the
 * message names each distinct outcome once. Two rules reaching the same number
 * are not evidence of anything.
 */
function dedupe(readings: readonly FramingReading[]): FramingReading[] {
  const seen = new Set<string>();
  const out: FramingReading[] = [];
  for (const reading of readings) {
    const key = reading.bytes === null ? `none:${reading.note}` : `bytes:${reading.bytes}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(reading);
  }
  return out;
}

/**
 * Split a Content-Length value on commas without trimming, so the caller can
 * tell an empty element from an absent one.
 *
 * The list form exists because RFC 9110 allows a recipient that received the
 * field more than once to have combined the occurrences into one comma
 * separated value, and it says such a list is acceptable exactly when every
 * element is the same. That makes "42, 42" legal and "42, 43" a conflict, and
 * it means a parser that reads the value as a single integer sees a malformed
 * length where the specification sees an agreeing list. Splitting first is the
 * only way to distinguish agreement from disagreement.
 */
export function splitList(value: string): string[] {
  return value.split(',');
}

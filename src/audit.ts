/**
 * The adjudication.
 *
 * The property being enforced is not "the headers parsed". It is: no two
 * conforming parsers assign different byte counts to the body of this block.
 * Those are different properties, and the second one cannot be checked at all
 * by code that has already reduced the field lines to a map, because the
 * evidence lives in the occurrences the map discarded.
 *
 * Everything here therefore works from the occurrence list produced by the
 * scanner. Where a value has more than one plausible reading, the refusal
 * carries the byte counts those readings produce, so that the reader of the log
 * is looking at the two messages rather than at the word "ambiguous".
 */

import {
  FramingConflictError,
  badOptions,
  chunkedNotFinal,
  conflictingFieldValues,
  conflictingLengths,
  duplicateContentLength,
  duplicateHost,
  emptyLengthElement,
  emptyTransferEncoding,
  lengthAndTransferEncoding,
  lengthOverflow,
  malformedLength,
  nonTokenTransferCoding,
  obsoleteIdentityCoding,
  repeatedChunked,
  tooManyFields,
  unterminatedTransferEncoding,
  type FramingReading,
} from './errors.js';
import { lengthReadings, splitList, strictLength } from './length.js';
import {
  asciiLowerCase,
  isToken,
  parseFields,
  splitLines,
  trimOws,
  widenBytes,
  type HeaderField,
} from './scan.js';

/** How the body of the message is delimited. */
export type Framing =
  /** The body is exactly this many bytes. A request with no framing fields yields zero. */
  | { readonly kind: 'length'; readonly bytes: number }
  /** The body is delimited by chunk size lines. */
  | { readonly kind: 'chunked' }
  /** The body ends when the connection closes. Only reachable for a response. */
  | { readonly kind: 'untilClose' };

export interface AuditOptions {
  /**
   * Whether the block belongs to a request or a response. It changes the
   * answer: a request with no framing field has no body, while a response with
   * no framing field is read until the connection closes. Defaults to
   * 'request', the stricter of the two.
   */
  readonly messageKind?: 'request' | 'response';
  /**
   * Accept a bare line feed as a line terminator. Off by default. Turning it on
   * is a statement that every parser downstream of you also splits on bare LF.
   */
  readonly allowBareLineFeed?: boolean;
  /**
   * Refuse a block that carries Content-Length more than once even when every
   * occurrence agrees. Off by default, because agreeing occurrences assign the
   * same byte count and so do not violate the property this module enforces.
   */
  readonly rejectDuplicateContentLength?: boolean;
  /** Maximum field lines accepted in one block. Defaults to 200. */
  readonly maxFields?: number;
  /** Maximum length of one field line. Defaults to 8192. */
  readonly maxLineLength?: number;
}

export interface FramingVerdict {
  readonly messageKind: 'request' | 'response';
  /** How long the body is, decided once and unambiguously. */
  readonly framing: Framing;
  /** Every field occurrence, in the order received. Nothing has been collapsed. */
  readonly fields: readonly HeaderField[];
  /** The agreed Content-Length, or null when the block carried none. */
  readonly contentLength: number | null;
  /** Transfer codings in the order applied, or null when the block carried none. */
  readonly transferCodings: readonly string[] | null;
  /** Folded names that appeared on more than one line, including harmless repeats. */
  readonly repeatedFields: readonly string[];
  /** Offset just past the empty line, or null when the block was not terminated by one. */
  readonly bodyOffset: number | null;
}

const DEFAULT_MAX_FIELDS = 200;
const DEFAULT_MAX_LINE_LENGTH = 8192;

function resolveOptions(options: AuditOptions): Required<AuditOptions> {
  const messageKind = options.messageKind ?? 'request';
  if (messageKind !== 'request' && messageKind !== 'response') {
    throw badOptions(
      `messageKind was ${JSON.stringify(messageKind)}, and the only values it accepts are "request" and ` +
        `"response". The distinction is not cosmetic: a request with no framing field has no body, while a ` +
        `response with no framing field is read until the connection closes, so guessing here would produce ` +
        `a body length that is wrong for half of all inputs.`,
    );
  }
  const maxFields = options.maxFields ?? DEFAULT_MAX_FIELDS;
  if (!Number.isInteger(maxFields) || maxFields < 1) {
    throw badOptions(
      `maxFields was ${JSON.stringify(maxFields)} and has to be a positive integer. It bounds the work this ` +
        `call does on input that has not been validated yet, so a zero or a fraction would either reject ` +
        `every block or fail to bound anything.`,
    );
  }
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  if (!Number.isInteger(maxLineLength) || maxLineLength < 1) {
    throw badOptions(
      `maxLineLength was ${JSON.stringify(maxLineLength)} and has to be a positive integer. It bounds the ` +
        `length of a single field line, and a limit below one would reject every field there is.`,
    );
  }
  return {
    messageKind,
    allowBareLineFeed: options.allowBareLineFeed ?? false,
    rejectDuplicateContentLength: options.rejectDuplicateContentLength ?? false,
    maxFields,
    maxLineLength,
  };
}

/** One Content-Length number together with where it was written. */
interface LengthClaim {
  readonly bytes: number;
  readonly field: HeaderField;
  readonly elementIndex: number;
}

/**
 * Read every Content-Length occurrence in the block, refusing on the first
 * value that does not have exactly one reading, and returning every claim so
 * the occurrences can be compared against each other afterwards.
 */
function readLengthClaims(fields: readonly HeaderField[]): LengthClaim[] {
  const claims: LengthClaim[] = [];

  for (const field of fields) {
    if (field.foldedName !== 'content-length') continue;

    const elements = splitList(field.value);
    for (let index = 0; index < elements.length; index += 1) {
      const element = trimOws(elements[index] ?? '');
      if (element.length === 0) {
        // An empty element is only reachable through the list form, except for
        // a wholly empty value, which lands here too and deserves the sharper
        // message about numeric coercion reading it as zero.
        if (elements.length === 1) {
          throw malformedLength(field.name, field.line, field.offset, field.value, lengthReadings(field.value));
        }
        throw emptyLengthElement(field.name, field.line, field.offset, field.value);
      }
      const parsed = strictLength(element);
      if (parsed.kind === 'malformed') {
        throw malformedLength(field.name, field.line, field.offset, element, lengthReadings(element));
      }
      if (parsed.kind === 'overflow') {
        throw lengthOverflow(field.name, field.line, field.offset, element);
      }
      claims.push({ bytes: parsed.bytes, field, elementIndex: index });
    }
  }

  return claims;
}

/**
 * Compare the claims against each other.
 *
 * This is the step the map based implementation cannot perform, because by the
 * time it runs there is one value left and it agrees with itself. The readings
 * built here name the first and the last claim specifically, since first wins
 * and last wins are the two behaviours actually deployed, and last wins is what
 * you get for free from an object literal or a plain assignment loop.
 */
function reconcileLengths(claims: readonly LengthClaim[], rejectDuplicates: boolean): number | null {
  if (claims.length === 0) return null;

  const first = claims[0];
  const last = claims[claims.length - 1];
  if (first === undefined || last === undefined) return null;

  const distinct: number[] = [];
  for (const claim of claims) {
    if (!distinct.includes(claim.bytes)) distinct.push(claim.bytes);
  }

  if (distinct.length > 1) {
    const readings: FramingReading[] = [
      {
        parser: `a parser that keeps the first value it sees, on line ${first.field.line + 1},`,
        bytes: first.bytes,
        note: `frames a body of ${first.bytes} bytes`,
      },
      {
        parser:
          `a parser that keeps the last value it sees, on line ${last.field.line + 1}, which is what building ` +
          `a plain object out of the field lines does without anybody choosing it,`,
        bytes: last.bytes,
        note: `frames a body of ${last.bytes} bytes`,
      },
    ];
    const occurrences = new Set(claims.map((claim) => claim.field.line)).size;
    throw conflictingLengths(distinct, readings, occurrences);
  }

  const agreed = first.bytes;
  const lines = [...new Set(claims.map((claim) => claim.field.line))];
  const fieldOccurrences = lines.length;
  if (rejectDuplicates && claims.length > 1) {
    throw duplicateContentLength(agreed, fieldOccurrences > 1 ? fieldOccurrences : claims.length, lines);
  }
  return agreed;
}

/** One transfer coding together with the field line that named it. */
interface CodingClaim {
  readonly coding: string;
  readonly field: HeaderField;
}

/**
 * Read the transfer codings in the order they were applied.
 *
 * Multiple Transfer-Encoding lines combine into one list rather than
 * conflicting, which is the opposite of Content-Length and is easy to get
 * backwards. The ordering matters more than the membership: chunked delimits
 * the body, so it has to be the coding applied last, and a block that applies
 * anything after it describes a body whose end no parser can find.
 */
function readCodings(fields: readonly HeaderField[]): CodingClaim[] {
  const claims: CodingClaim[] = [];

  for (const field of fields) {
    if (field.foldedName !== 'transfer-encoding') continue;

    const elements = splitList(field.value);
    for (const raw of elements) {
      const element = trimOws(raw);
      if (element.length === 0) {
        // A lone empty value and an empty list element are the same refusal
        // here: the field is present and names nothing, and presence alone is
        // enough to make some parsers switch to chunked framing.
        throw emptyTransferEncoding(field.name, field.line, field.offset);
      }
      // Transfer codings may carry parameters after a semicolon. Only the name
      // decides framing, so the parameters are not interpreted, but the name in
      // front of them still has to be a token.
      const semicolon = element.indexOf(';');
      const name = trimOws(semicolon === -1 ? element : element.slice(0, semicolon));
      if (!isToken(name)) {
        throw nonTokenTransferCoding(field.name, field.line, field.offset, element);
      }
      claims.push({ coding: asciiLowerCase(name), field });
    }
  }

  return claims;
}

function validateCodings(claims: readonly CodingClaim[], messageKind: 'request' | 'response'): boolean {
  const first = claims[0];
  if (first === undefined) return false;

  const codings = claims.map((claim) => claim.coding);
  const line = first.field.line;
  const offset = first.field.offset;
  const name = first.field.name;

  const identity = claims.find((claim) => claim.coding === 'identity');
  if (identity !== undefined) {
    throw obsoleteIdentityCoding(identity.field.name, identity.field.line, identity.field.offset);
  }

  const chunkedCount = codings.filter((coding) => coding === 'chunked').length;
  if (chunkedCount > 1) throw repeatedChunked(name, line, offset, chunkedCount);
  if (chunkedCount === 1 && codings[codings.length - 1] !== 'chunked') {
    throw chunkedNotFinal(name, line, offset, codings);
  }
  if (chunkedCount === 0) {
    // A response in this state is read until the connection closes, which is a
    // defined and unambiguous framing. A request has no such fallback, because
    // the connection carries the next request and nothing marks where this body
    // stops, so the two ends would have to guess and would guess differently.
    if (messageKind === 'request') throw unterminatedTransferEncoding(name, line, offset, codings);
    return false;
  }
  return true;
}

/**
 * Audit a header block and return the one framing it describes, or refuse.
 *
 * Byte input is preferred. A string is accepted, and the offsets in any error
 * are then code unit indexes rather than byte offsets, which is only a
 * difference if the caller decoded non ASCII bytes on the way in.
 */
export function auditFraming(block: string | Uint8Array, options: AuditOptions = {}): FramingVerdict {
  const resolved = resolveOptions(options);
  const text = typeof block === 'string' ? block : widenBytes(block);

  const { lines, bodyOffset } = splitLines(text, {
    allowBareLineFeed: resolved.allowBareLineFeed,
    maxLineLength: resolved.maxLineLength,
  });
  if (lines.length > resolved.maxFields) throw tooManyFields(lines.length, resolved.maxFields);

  const fields = parseFields(lines);

  const hostLines = fields.filter((field) => field.foldedName === 'host').map((field) => field.line);
  if (resolved.messageKind === 'request' && hostLines.length > 1) {
    throw duplicateHost(hostLines.length, hostLines);
  }

  const lengthClaims = readLengthClaims(fields);
  const codingClaims = readCodings(fields);

  // The both present check runs before the codings are validated in detail,
  // because a block carrying both fields is the highest severity finding here
  // and the reader deserves that answer rather than a complaint about the
  // coding order in a field that should not have been sent at all.
  if (lengthClaims.length > 0 && codingClaims.length > 0) {
    const claimed = lengthClaims[0];
    const bytes = claimed === undefined ? null : claimed.bytes;
    const codings = codingClaims.map((claim) => claim.coding);
    const readings: FramingReading[] = [
      {
        parser: 'a parser that applies the specification and lets Transfer-Encoding win,',
        bytes: null,
        note: `frames the body with the ${codings.join(', ')} coding and reads chunk size lines`,
      },
      {
        parser:
          'a parser that does not implement chunked transfer coding, or that checks Content-Length first, ' +
          'which describes a great many load balancers and application servers,',
        bytes,
        note: bytes === null ? 'frames the body with the length it was given' : `frames a body of ${bytes} bytes`,
      },
    ];
    throw lengthAndTransferEncoding(readings);
  }

  const contentLength = reconcileLengths(lengthClaims, resolved.rejectDuplicateContentLength);
  const chunked = validateCodings(codingClaims, resolved.messageKind);

  let framing: Framing;
  if (chunked) {
    framing = { kind: 'chunked' };
  } else if (contentLength !== null) {
    framing = { kind: 'length', bytes: contentLength };
  } else if (codingClaims.length > 0) {
    // Reachable only for a response whose codings do not end in chunked. The
    // request case threw in validateCodings.
    framing = { kind: 'untilClose' };
  } else if (resolved.messageKind === 'response') {
    framing = { kind: 'untilClose' };
  } else {
    framing = { kind: 'length', bytes: 0 };
  }

  const seen = new Set<string>();
  const repeated: string[] = [];
  for (const field of fields) {
    if (seen.has(field.foldedName)) {
      if (!repeated.includes(field.foldedName)) repeated.push(field.foldedName);
    } else {
      seen.add(field.foldedName);
    }
  }

  return {
    messageKind: resolved.messageKind,
    framing,
    fields,
    contentLength,
    transferCodings: codingClaims.length > 0 ? codingClaims.map((claim) => claim.coding) : null,
    repeatedFields: repeated,
    bodyOffset,
  };
}

export type AuditOutcome =
  | { readonly ok: true; readonly verdict: FramingVerdict }
  | { readonly ok: false; readonly error: FramingConflictError };

/**
 * The same audit, returning the refusal instead of throwing it. Only a
 * FramingConflictError is caught: anything else is a bug in this module and
 * swallowing it would hide it behind a plausible looking rejection.
 */
export function tryAuditFraming(block: string | Uint8Array, options: AuditOptions = {}): AuditOutcome {
  try {
    return { ok: true, verdict: auditFraming(block, options) };
  } catch (error) {
    if (error instanceof FramingConflictError) return { ok: false, error };
    throw error;
  }
}

/** Every occurrence of a field, matched case insensitively, in the order received. */
export function fieldsNamed(verdict: FramingVerdict, name: string): readonly HeaderField[] {
  const folded = asciiLowerCase(name);
  return verdict.fields.filter((field) => field.foldedName === folded);
}

/**
 * Read one value for a field, refusing when the occurrences do not agree.
 *
 * This is the generalisation of the Content-Length rule to every other field.
 * Returning the first or the last occurrence is what a header map does for you
 * silently, and for Host or Authorization or X-Forwarded-For the consequence of
 * picking wrong is the same shape as a smuggled request: two hops act on two
 * different values and the check performed at one of them was about something
 * the other never saw.
 */
export function readSingleValue(verdict: FramingVerdict, name: string): string | null {
  const matches = fieldsNamed(verdict, name);
  const first = matches[0];
  if (first === undefined) return null;
  const distinct = [...new Set(matches.map((field) => field.value))];
  if (distinct.length > 1) {
    throw conflictingFieldValues(
      first.name,
      matches.map((field) => field.value),
      matches.map((field) => field.line),
    );
  }
  return first.value;
}

/**
 * framing-conflict-audit
 *
 * Decide whether a received header block frames exactly one message, and refuse
 * any block that two conforming parsers could read differently.
 *
 * The property this enforces is narrower and stranger than "the headers
 * parsed". Parsing succeeds on all of the inputs below. What fails is agreement
 * about where the body ends, and a body boundary that two hops disagree about
 * is not a parse error, it is a second request hiding inside the first one.
 *
 * WHY A LIST AND NOT A MAP. The natural representation of header fields is an
 * object keyed by name, and building one is where this problem is usually lost.
 * Two Content-Length lines collapse into one value under last wins, no error is
 * raised, and the audit that runs afterwards inspects a single unambiguous
 * length that no peer on the wire ever agreed on. The evidence was thrown away
 * before the question was asked. Nothing in this module ever holds a map: every
 * occurrence survives, and collapsing happens only after the occurrences have
 * been compared.
 *
 * WHY THE NAME IS FOLDED WITH AN ASCII ONLY MAPPING. Keying duplicate detection
 * on the raw field name misses that Content-Length and content-length are one
 * field. Keying it on toLowerCase introduces the opposite bug, because that
 * mapping folds U+212A KELVIN SIGN onto the letter k, so a name no peer treats
 * as equal to a known header becomes equal to it here. Non ASCII names are
 * refused and the fold is ASCII only.
 *
 * WHY THE LENGTH GRAMMAR IS ENFORCED EXACTLY. A scan that stops at the first
 * non digit reads "42abc" as 42. Numeric coercion reads "0x2A" as 42 and "+42"
 * as 42 and the empty value as 0. parseInt reads "4.2e1" as 4 where coercion
 * reads it as 42. Each of those is a byte count that some other implementation
 * does not compute, and the failure is silent on both sides. The comma
 * separated list form is the one place where repetition is legal, and only when
 * the elements agree, so the list is split before anything is parsed.
 *
 * WHY CONTINUATION LINES ARE REFUSED RATHER THAN JOINED. A field value may span
 * lines, so a splitter that cuts each line at its first colon reads
 * "\tContent-Length: 5" as a field whose name starts with whitespace. One
 * implementation trims that name into a real header and another rejects it. The
 * fold is refused outright, because joining it would be a third behaviour and a
 * third behaviour does not make anybody agree.
 *
 * Zero dependencies. Node builtins only. This is defensive code: it exists to
 * reject ambiguous input at the edge, not to construct it.
 */

export {
  auditFraming,
  tryAuditFraming,
  fieldsNamed,
  readSingleValue,
  type AuditOptions,
  type AuditOutcome,
  type Framing,
  type FramingVerdict,
} from './audit.js';

export {
  asciiLowerCase,
  isToken,
  trimOws,
  type HeaderField,
  type SourceLine,
} from './scan.js';

export { isDigitRun, lengthReadings, strictLength, type StrictLength } from './length.js';

export {
  FramingConflictError,
  type FramingErrorCode,
  type FramingErrorDetails,
  type FramingReading,
} from './errors.js';

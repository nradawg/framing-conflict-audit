/**
 * Every refusal this module makes, and the sentences it uses to explain the
 * refusal.
 *
 * The messages are long on purpose. A framing conflict is never a typo. It is
 * either an intermediary that rewrote a header block on the way through, or
 * somebody deliberately writing a block that two parsers in the same chain will
 * read differently so that one message becomes two. A log line that says
 * "invalid header" tells the person on call neither of those things, and gives
 * them nothing to hand the team that owns the proxy.
 *
 * Where a refusal is about framing rather than syntax, the error carries a list
 * of `readings`: the byte counts that different plausible parsers would assign
 * to the body of this exact block. That list is the evidence. It is what turns
 * "we rejected it" into "here are the two messages this block could have been".
 */

/** Body length that one particular parsing rule would assign to this block. */
export interface FramingReading {
  /** The rule a parser follows to reach this reading, phrased as a noun. */
  readonly parser: string;
  /** Body length in bytes under this reading, or null when the rule assigns no byte count. */
  readonly bytes: number | null;
  /** What this reading does, as a clause that follows the parser phrase. */
  readonly note: string;
}

export type FramingErrorCode =
  /** The header block did not end where the caller said it did. */
  | 'trailingData'
  /** A line began with a space or a tab, continuing the value of the line above it. */
  | 'foldedFieldLine'
  /** The very first line began with a space or a tab, so there is nothing to continue. */
  | 'foldWithoutField'
  /** A line feed appeared without the carriage return that must precede it. */
  | 'bareLineFeed'
  /** A carriage return appeared without the line feed that must follow it. */
  | 'bareCarriageReturn'
  /** A field line contained no colon at all. */
  | 'missingColon'
  /** A field line began with its colon, so the field has no name. */
  | 'emptyFieldName'
  /** Whitespace sat between the field name and the colon. */
  | 'whitespaceBeforeColon'
  /** A field name contained a character that is not a token character. */
  | 'nonTokenFieldName'
  /** A field name contained a byte outside US-ASCII. */
  | 'nonAsciiFieldName'
  /** A field value contained a control character. */
  | 'controlInFieldValue'
  /** A field line was longer than the configured limit. */
  | 'lineTooLong'
  /** The block contained more field lines than the configured limit. */
  | 'tooManyFields'
  /** A Content-Length value was not a bare run of ASCII digits. */
  | 'malformedLength'
  /** A Content-Length value was a run of digits too large to survive as an exact integer. */
  | 'lengthOverflow'
  /** An element of a comma separated Content-Length list was empty. */
  | 'emptyLengthElement'
  /** Two Content-Length readings of this block disagree. */
  | 'conflictingLengths'
  /** Content-Length appeared more than once and the caller asked for that to be refused. */
  | 'duplicateContentLength'
  /** Both Content-Length and Transfer-Encoding framed the same message. */
  | 'lengthAndTransferEncoding'
  /** Transfer-Encoding was present but named no transfer coding. */
  | 'emptyTransferEncoding'
  /** A transfer coding name was not a token. */
  | 'nonTokenTransferCoding'
  /** The chunked coding was applied and was not the last coding applied. */
  | 'chunkedNotFinal'
  /** The chunked coding was named more than once. */
  | 'repeatedChunked'
  /** Transfer-Encoding named the obsolete identity coding. */
  | 'obsoleteIdentityCoding'
  /** A request carried a Transfer-Encoding that does not end in chunked. */
  | 'unterminatedTransferEncoding'
  /** A request carried more than one Host field. */
  | 'duplicateHost'
  /** A caller asked for a single value from a field that has conflicting occurrences. */
  | 'conflictingFieldValues'
  /** The options passed to this module are not usable. */
  | 'badOptions';

export interface FramingErrorDetails {
  /** Zero based index of the offending line within the header block, when one applies. */
  readonly line?: number;
  /** Offset of the offending position, in bytes for byte input and in code units for string input. */
  readonly offset?: number;
  /** Field name exactly as it was received, when one applies. */
  readonly field?: string;
  /** The value that was being read when the refusal happened. */
  readonly value?: string;
  /** Body lengths that different parsers would assign to this block. */
  readonly readings?: readonly FramingReading[];
}

export class FramingConflictError extends Error {
  readonly code: FramingErrorCode;
  readonly details: FramingErrorDetails;

  constructor(code: FramingErrorCode, message: string, details: FramingErrorDetails = {}) {
    super(message);
    this.name = 'FramingConflictError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Quote a value for a message without letting a hostile field value turn one
 * log line into several, and without pasting a whole header block into an
 * exception. JSON.stringify escapes CR and LF, which is the entire point here:
 * the values this module refuses are frequently the ones carrying line breaks.
 */
export function quote(text: string, max = 80): string {
  const shown = text.length <= max ? text : `${text.slice(0, max)}...`;
  return JSON.stringify(shown);
}

/** Describe a position the way a bug report should refer to it. */
export function where(line: number, offset: number): string {
  return `on line ${line + 1} of the header block (offset ${offset})`;
}

/** Render a byte as the two digit hex a packet capture would show. */
export function hexByte(byte: number): string {
  return `0x${byte.toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Turn the list of readings into the sentence that carries the whole argument:
 * these are the different messages this one block describes.
 */
export function renderReadings(readings: readonly FramingReading[]): string {
  return readings.map((reading) => `${reading.parser} ${reading.note}`).join('; ');
}

export function trailingData(offset: number, line: number): FramingConflictError {
  return new FramingConflictError(
    'trailingData',
    `The header block ended at the empty line ${where(line, offset)}, but there are more bytes after it. ` +
      `Those bytes are the message body, not header fields, and this call audits the header section only. ` +
      `Passing the body in as well would let a Content-Length line that appears inside the body be counted ` +
      `as a header field, which is precisely the confusion this module exists to detect rather than to ` +
      `commit. Slice the input at the given offset and pass only the bytes before it.`,
    { offset, line },
  );
}

export function bareLineFeed(line: number, offset: number): FramingConflictError {
  return new FramingConflictError(
    'bareLineFeed',
    `A line feed appears ${where(line, offset)} without the carriage return that has to precede it. HTTP/1.1 ` +
      `terminates every header line with CRLF, and recipients disagree about a bare LF: many accept it for ` +
      `compatibility, some reject the message, and a few treat it as an ordinary byte inside the value. That ` +
      `disagreement is exactly how one block becomes two messages, because a field line hidden behind a bare ` +
      `LF is a header to the lenient peer and part of a value to the strict one. Terminate every line with ` +
      `CRLF, or pass allowBareLineFeed if every parser downstream of you is known to split on bare LF too.`,
    { line, offset },
  );
}

export function bareCarriageReturn(line: number, offset: number): FramingConflictError {
  return new FramingConflictError(
    'bareCarriageReturn',
    `A carriage return appears ${where(line, offset)} and is not followed by a line feed. There is no option ` +
      `to allow this, because the split between parsers is total: a carriage return is not a line terminator ` +
      `in HTTP/1.1, so a conforming parser reads the rest of the line as part of the current field value, ` +
      `while several widely deployed parsers end the line there. A block containing "Content-Length: 5\\rX" ` +
      `therefore has two readings that no amount of care downstream can reconcile. Remove the carriage ` +
      `return or reject the message at the edge.`,
    { line, offset },
  );
}

export function foldWithoutField(line: number, offset: number, text: string): FramingConflictError {
  return new FramingConflictError(
    'foldWithoutField',
    `The first line of the header block, ${quote(text)}, begins with a space or a tab, which marks it as the ` +
      `continuation of a field value. There is no field above it to continue. Recipients handle this ` +
      `differently: some discard the line, some treat it as a malformed field, and some join it to the ` +
      `request line that came before the block. Since the reading of the whole block depends on which of ` +
      `those happens, the block is refused. Check whether you sliced the message one line late, so that the ` +
      `start line is still attached to the block you passed in.`,
    { line, offset, value: text },
  );
}

export function foldedFieldLine(
  line: number,
  offset: number,
  text: string,
  previousField: string,
): FramingConflictError {
  const colon = text.indexOf(':');
  const invented =
    colon > 0
      ? ` A splitter that keys on the first colon of each line will read this line as a field named ` +
        `${quote(text.slice(0, colon))}, whose name begins with whitespace. One implementation trims that ` +
        `name and gets a real header field out of a fragment of somebody else's value; another rejects the ` +
        `name because a field name may not contain whitespace. That is one block and two header sets.`
      : '';
  return new FramingConflictError(
    'foldedFieldLine',
    `The line ${where(line, offset)}, ${quote(text)}, begins with a space or a tab, so it is an obsolete line ` +
      `fold continuing the value of ${quote(previousField)}. RFC 9112 removed line folding from the ` +
      `protocol and requires recipients of a request to reject it.${invented} Send the field value on a ` +
      `single line. If you actually need the whitespace, it belongs inside the value on that one line.`,
    { line, offset, field: previousField, value: text },
  );
}

export function missingColon(line: number, offset: number, text: string): FramingConflictError {
  return new FramingConflictError(
    'missingColon',
    `The line ${where(line, offset)}, ${quote(text)}, contains no colon, so it names no field and carries no ` +
      `value. A line like this usually means the header block was cut in the wrong place or that a value ` +
      `containing a line break was written into the block unescaped. Either way the recipients that skip ` +
      `unparsable lines and the recipients that reject the message are now looking at different header ` +
      `sets. Find the value that contains the line break and reject it at the point where it was set.`,
    { line, offset, value: text },
  );
}

export function emptyFieldName(line: number, offset: number, text: string): FramingConflictError {
  return new FramingConflictError(
    'emptyFieldName',
    `The line ${where(line, offset)}, ${quote(text)}, begins with a colon, so the field name is empty. A ` +
      `field name is one or more token characters and cannot be empty. Some parsers drop such a line and ` +
      `some store it under the empty string, which means a later lookup for a field either finds it or does ` +
      `not depending on whose parser ran. Remove the line or give the field a name.`,
    { line, offset, value: text },
  );
}

export function whitespaceBeforeColon(line: number, offset: number, name: string): FramingConflictError {
  return new FramingConflictError(
    'whitespaceBeforeColon',
    `The field name ${quote(name)} ${where(line, offset)} is followed by whitespace before its colon. RFC ` +
      `9112 requires a server to reject any request with whitespace there, and the reason is request ` +
      `smuggling: a proxy that trims the name forwards a header named "Content-Length" while the origin ` +
      `behind it sees a field whose name is not a token and ignores the line, so the two ends of the ` +
      `connection disagree about how long the body is. Remove the whitespace between the name and the colon.`,
    { line, offset, field: name },
  );
}

export function nonTokenFieldName(
  line: number,
  offset: number,
  name: string,
  badIndex: number,
): FramingConflictError {
  const code = name.charCodeAt(badIndex);
  return new FramingConflictError(
    'nonTokenFieldName',
    `The field name ${quote(name)} ${where(line, offset)} contains ${hexByte(code)} at position ${badIndex}, ` +
      `which is not a token character. Field names are drawn from the token set: letters, digits, and the ` +
      `punctuation "!#$%&'*+-.^_\`|~". A name outside that set is not portable, because a parser that ` +
      `accepts it and a parser that rejects the line end up with different fields, and a name that differs ` +
      `from a real field only by an unusual character is how a field gets past a filter that is looking for ` +
      `the real one. Send a name made only of token characters.`,
    { line, offset, field: name },
  );
}

export function nonAsciiFieldName(
  line: number,
  offset: number,
  name: string,
  badIndex: number,
): FramingConflictError {
  const code = name.charCodeAt(badIndex);
  return new FramingConflictError(
    'nonAsciiFieldName',
    `The field name ${quote(name)} ${where(line, offset)} contains the non ASCII code unit ` +
      `U+${code.toString(16).toUpperCase().padStart(4, '0')} at position ${badIndex}. Field names are ASCII ` +
      `tokens and are compared case insensitively, and case folding a non ASCII name is where the trouble ` +
      `starts: the JavaScript toLowerCase method folds U+212A KELVIN SIGN to the letter k and expands ` +
      `U+0130 to two code units, so a name that is not equal to a known header name before folding can ` +
      `become equal to it afterwards. This module refuses non ASCII names outright and folds case with an ` +
      `ASCII only mapping, so no such collision can be constructed. Send the name as ASCII.`,
    { line, offset, field: name },
  );
}

export function controlInFieldValue(
  line: number,
  offset: number,
  field: string,
  value: string,
  badIndex: number,
): FramingConflictError {
  const code = value.charCodeAt(badIndex);
  const extra =
    code === 0
      ? ` A NUL truncates the value in every consumer written in C further down the stack, so the value that ` +
        `passed your check is not the value that gets used.`
      : '';
  return new FramingConflictError(
    'controlInFieldValue',
    `The value of ${quote(field)} ${where(line, offset)} contains the control character ${hexByte(code)} at ` +
      `position ${badIndex}. Header field values carry visible characters, spaces, and horizontal tabs, and ` +
      `nothing else.${extra} Control characters in a value are how a single field becomes several fields in ` +
      `a peer that re serialises the block. Reject the value where it was set rather than stripping the ` +
      `character here, because stripping changes what the sender asked for without telling anybody.`,
    { line, offset, field, value },
  );
}

export function lineTooLong(line: number, offset: number, length: number, limit: number): FramingConflictError {
  return new FramingConflictError(
    'lineTooLong',
    `The field line ${where(line, offset)} is ${length} units long, over the configured limit of ${limit}. ` +
      `Recipients enforce their own limits and they do not agree on the number, so an oversized line is ` +
      `accepted whole by one peer, truncated by another, and refused by a third, which means the field set ` +
      `differs by peer. Raise maxLineLength if your whole chain really does accept lines this long, or ` +
      `shorten the field.`,
    { line, offset },
  );
}

export function tooManyFields(count: number, limit: number): FramingConflictError {
  return new FramingConflictError(
    'tooManyFields',
    `The header block contains ${count} field lines, over the configured limit of ${limit}. A block this ` +
      `large is either an attack on the parser or a caller that concatenated several messages, and in both ` +
      `cases the limits of the peers further along the chain will start to differ. Raise maxFields ` +
      `deliberately if you need to accept blocks this size.`,
    {},
  );
}

export function malformedLength(
  field: string,
  line: number,
  offset: number,
  element: string,
  readings: readonly FramingReading[],
): FramingConflictError {
  const witness = readings.length > 0 ? ` Reading this value: ${renderReadings(readings)}.` : '';
  return new FramingConflictError(
    'malformedLength',
    `The Content-Length value ${quote(element)} ${where(line, offset)} is not a bare run of ASCII digits. ` +
      `The grammar is one or more digits with no sign, no whitespace, no radix prefix, and nothing ` +
      `trailing, and every deviation from it is a place where two parsers produce two different body ` +
      `lengths rather than one error.${witness} A value with more than one plausible reading has no correct ` +
      `answer, so the message is refused instead of being framed by whichever rule this process happens to ` +
      `use. Send the length as digits only.`,
    { field, line, offset, value: element, readings },
  );
}

export function lengthOverflow(
  field: string,
  line: number,
  offset: number,
  element: string,
): FramingConflictError {
  const asNumber = Number(element);
  return new FramingConflictError(
    'lengthOverflow',
    `The Content-Length value ${quote(element)} ${where(line, offset)} is a valid run of digits but is ` +
      `larger than 9007199254740991, the largest integer a JavaScript number holds exactly. Converting it ` +
      `here yields ${asNumber}, which is a different byte count from the one a peer using 64 bit integers ` +
      `computes, and a body length that is off by even one byte leaves a byte on the connection that the ` +
      `next parse reads as the start of another message. This module will not return a length it cannot ` +
      `represent. Read the value as a BigInt if you genuinely need lengths this large, and note that no ` +
      `real body is eight petabytes.`,
    { field, line, offset, value: element },
  );
}

export function emptyLengthElement(
  field: string,
  line: number,
  offset: number,
  value: string,
): FramingConflictError {
  return new FramingConflictError(
    'emptyLengthElement',
    `The Content-Length value ${quote(value)} ${where(line, offset)} is a comma separated list with an empty ` +
      `element in it. The list form is only legal when every element is the same length, and an empty ` +
      `element is not a length at all: a parser that skips empty elements reads the list as a single ` +
      `agreed value, while a parser that coerces the empty string numerically reads it as the length zero ` +
      `and finds the list inconsistent. Send one value, or a list whose elements are all the same digits.`,
    { field, line, offset, value },
  );
}

export function conflictingLengths(
  values: readonly number[],
  readings: readonly FramingReading[],
  occurrences: number,
): FramingConflictError {
  const shown = values.join(', ');
  const source =
    occurrences > 1
      ? `${occurrences} Content-Length fields in this block disagree`
      : `one Content-Length field in this block carries a list whose elements disagree`;
  return new FramingConflictError(
    'conflictingLengths',
    `The ${source}: the values present are ${shown}. This is the case that a header map cannot even ` +
      `represent, which is why it is so often missed: building an object from the field lines keeps ` +
      `whichever value was written last and throws the rest away, so the audit that runs afterwards ` +
      `inspects a single unambiguous number that no peer on the wire ever agreed on. Concretely, ` +
      `${renderReadings(readings)}. Both peers proceed without error, they simply cut the byte stream in ` +
      `different places, and the bytes one of them leaves behind are read as the beginning of another ` +
      `request. Reject the message at the first hop that sees it and find the intermediary that added the ` +
      `second value.`,
    { readings },
  );
}

export function duplicateContentLength(
  value: number,
  occurrences: number,
  lines: readonly number[],
): FramingConflictError {
  return new FramingConflictError(
    'duplicateContentLength',
    `Content-Length appears ${occurrences} times in this block (lines ${lines.map((n) => n + 1).join(', ')}) ` +
      `and every occurrence carries the same value, ${value}. The framing is therefore not ambiguous, and ` +
      `this refusal is the one you asked for by setting rejectDuplicateContentLength. It is a reasonable ` +
      `thing to ask for: nothing legitimate emits the field twice, so a duplicate means some intermediary ` +
      `added a value rather than replacing one, and the next block it rewrites may not be so lucky as to ` +
      `agree with itself. Clear the option to accept agreeing duplicates.`,
    { field: 'Content-Length', value: String(value) },
  );
}

export function lengthAndTransferEncoding(readings: readonly FramingReading[]): FramingConflictError {
  return new FramingConflictError(
    'lengthAndTransferEncoding',
    `This block carries both Content-Length and Transfer-Encoding. The specification resolves the conflict ` +
      `on paper, saying Transfer-Encoding wins and the Content-Length must be removed, but the resolution ` +
      `does not survive contact with a chain of proxies, because a peer that does not implement chunked ` +
      `transfer coding falls back to the length it can understand. So ${renderReadings(readings)}. Two ` +
      `readings of one block is the definition of request smuggling, and the header that decides which ` +
      `reading you get is chosen by whichever hop is least strict. Reject the message rather than picking ` +
      `a winner, and remove the field that the sender should not have set.`,
    { readings },
  );
}

export function emptyTransferEncoding(field: string, line: number, offset: number): FramingConflictError {
  return new FramingConflictError(
    'emptyTransferEncoding',
    `The Transfer-Encoding field ${where(line, offset)} names no transfer coding. The field exists, so a ` +
      `parser that only tests for its presence concludes the body is chunked and looks for a chunk size ` +
      `line; a parser that reads the value finds nothing to apply and falls back to the length framing or ` +
      `to reading until the connection closes. An empty value is therefore worse than an absent field. ` +
      `Remove the field, or name the coding that was actually applied.`,
    { field, line, offset },
  );
}

export function nonTokenTransferCoding(
  field: string,
  line: number,
  offset: number,
  coding: string,
): FramingConflictError {
  return new FramingConflictError(
    'nonTokenTransferCoding',
    `The transfer coding ${quote(coding)} ${where(line, offset)} is not a token. Coding names are token ` +
      `characters only, and a name that is close to but not equal to "chunked" is the standard way to get ` +
      `one hop to apply chunked framing while the next hop treats the whole field as unrecognised. Send a ` +
      `coding name made only of token characters.`,
    { field, line, offset, value: coding },
  );
}

export function chunkedNotFinal(
  field: string,
  line: number,
  offset: number,
  codings: readonly string[],
): FramingConflictError {
  return new FramingConflictError(
    'chunkedNotFinal',
    `Transfer-Encoding names the codings ${codings.join(', ')} ${where(line, offset)}, and chunked is not ` +
      `the last of them. Chunked is what delimits the body, so it has to be applied last, and a block that ` +
      `applies something after it describes a body whose end nobody can find: one parser looks for chunk ` +
      `size lines that the outer coding has already obscured, and another gives up on the field and reads ` +
      `to the end of the connection. Put chunked last, which is the only order that frames anything.`,
    { field, line, offset, value: codings.join(', ') },
  );
}

export function repeatedChunked(field: string, line: number, offset: number, count: number): FramingConflictError {
  return new FramingConflictError(
    'repeatedChunked',
    `Transfer-Encoding applies the chunked coding ${count} times ${where(line, offset)}. Chunked may be ` +
      `applied once. A repeat is not a body wrapped twice, it is a probe: a peer that stops scanning at the ` +
      `first chunked and a peer that requires the last coding to be chunked read this field differently, ` +
      `and once they do the body boundary differs between them. Name chunked once.`,
    { field, line, offset },
  );
}

export function obsoleteIdentityCoding(field: string, line: number, offset: number): FramingConflictError {
  return new FramingConflictError(
    'obsoleteIdentityCoding',
    `Transfer-Encoding names the identity coding ${where(line, offset)}. RFC 9112 removed identity from the ` +
      `list of transfer codings, and recipients split on what remains: some read it as "no coding applied, ` +
      `use the length instead", and some read it as an unrecognised coding and refuse the message or read ` +
      `until the connection closes. Those are two different body lengths from one field. Remove the field ` +
      `if no coding was applied.`,
    { field, line, offset },
  );
}

export function unterminatedTransferEncoding(
  field: string,
  line: number,
  offset: number,
  codings: readonly string[],
): FramingConflictError {
  return new FramingConflictError(
    'unterminatedTransferEncoding',
    `This request carries Transfer-Encoding: ${codings.join(', ')} ${where(line, offset)}, which does not ` +
      `end in chunked, so nothing in the message says where the body stops. A response in this state is ` +
      `read until the connection closes, but a request has no such fallback, because the connection stays ` +
      `open for the next request and the server would have to guess which bytes belong to which. RFC 9112 ` +
      `requires the server to answer 400 here. Apply chunked as the final coding, or send Content-Length ` +
      `and no Transfer-Encoding at all.`,
    { field, line, offset, value: codings.join(', ') },
  );
}

export function duplicateHost(occurrences: number, lines: readonly number[]): FramingConflictError {
  return new FramingConflictError(
    'duplicateHost',
    `This request carries ${occurrences} Host fields (lines ${lines.map((n) => n + 1).join(', ')}). A ` +
      `request has exactly one Host, and RFC 9112 requires a server to reject one that has more. Host ` +
      `selects the origin the request is routed to, so a front end that keeps the first value and a back ` +
      `end that keeps the last will deliver the same request to two different virtual hosts, which turns ` +
      `an authorisation check performed at the front into a check on the wrong site. Send one Host.`,
    { field: 'Host' },
  );
}

export function conflictingFieldValues(
  field: string,
  values: readonly string[],
  lines: readonly number[],
): FramingConflictError {
  return new FramingConflictError(
    'conflictingFieldValues',
    `The field ${quote(field)} appears ${values.length} times with values that are not all equal ` +
      `(lines ${lines.map((n) => n + 1).join(', ')}): ${values.map((v) => quote(v, 40)).join(', ')}. You ` +
      `asked this call for one value, and there is no single value to give you. Returning the first would ` +
      `match some peers and returning the last would match others, and the choice is not one a library can ` +
      `make on your behalf, because the peer that disagrees with the choice is the one that matters. Read ` +
      `every occurrence from the verdict and decide explicitly, or reject the message.`,
    { field, value: values.join(', ') },
  );
}

export function badOptions(message: string): FramingConflictError {
  return new FramingConflictError('badOptions', message, {});
}

/**
 * Turning a header block into field occurrences.
 *
 * The output of this file is a LIST, never a map. That is the single decision
 * everything else in the module depends on. A map keyed by field name is the
 * natural shape for header fields and it is the wrong one here, because the
 * question this module answers is whether the block frames one message, and a
 * block that frames two frames them by carrying two values for the same field.
 * The moment you write `headers[name] = value` you have thrown away the second
 * value and can no longer ask the question. The audit that runs afterwards then
 * inspects one unambiguous length and reports agreement, having personally
 * manufactured the agreement it is reporting.
 *
 * So: every occurrence survives scanning, in the order it was received, with
 * the line it came from. Collapsing happens later, in the open, and only after
 * the occurrences have been compared.
 */

import {
  bareCarriageReturn,
  bareLineFeed,
  controlInFieldValue,
  emptyFieldName,
  foldWithoutField,
  foldedFieldLine,
  lineTooLong,
  missingColon,
  nonAsciiFieldName,
  nonTokenFieldName,
  trailingData,
  whitespaceBeforeColon,
} from './errors.js';

const HTAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SP = 0x20;
const DEL = 0x7f;

/** One physical line of the header block, before any interpretation. */
export interface SourceLine {
  /** Line content with the terminator removed. */
  readonly text: string;
  /** Zero based index of this line within the block. */
  readonly index: number;
  /** Offset of the first unit of this line within the block. */
  readonly offset: number;
  /** How the line ended. A final line with no terminator reports 'none'. */
  readonly terminator: 'crlf' | 'lf' | 'none';
}

/** One received field line. Two lines with the same name produce two of these. */
export interface HeaderField {
  /** The name exactly as received, with its original case. */
  readonly name: string;
  /** The name folded with an ASCII only mapping, for comparison. */
  readonly foldedName: string;
  /** The value with leading and trailing spaces and tabs removed. */
  readonly value: string;
  /** The value as received, from just after the colon to the end of the line. */
  readonly rawValue: string;
  /** Zero based index of the line this field came from. */
  readonly line: number;
  /** Offset of the first unit of the field name. */
  readonly offset: number;
}

export interface ScanLimits {
  readonly allowBareLineFeed: boolean;
  readonly maxLineLength: number;
}

/**
 * Widen bytes to a string one unit per byte so that every offset this module
 * reports is a byte offset into the input the caller actually holds.
 *
 * Decoding as UTF-8 would be wrong twice over. It changes the offsets, so an
 * error can no longer point at a position in the packet capture, and it makes
 * two distinct byte sequences compare equal once they normalise, which is the
 * opposite of what an audit for ambiguity wants. Field names are checked for
 * ASCII separately, so nothing downstream ever interprets a byte above 0x7F.
 */
export function widenBytes(input: Uint8Array): string {
  let out = '';
  const chunk = 4096;
  for (let start = 0; start < input.length; start += chunk) {
    out += String.fromCharCode(...input.subarray(start, start + chunk));
  }
  return out;
}

/**
 * Fold a name to lower case using only the ASCII mapping.
 *
 * String.prototype.toLowerCase is the obvious call and it is not safe for this.
 * It folds U+212A KELVIN SIGN to the letter k and expands U+0130 to two code
 * units, so two names that are different before folding can become equal after
 * it. Duplicate detection keyed on a Unicode fold therefore has collisions that
 * a peer performing an ASCII comparison does not have, and a name crafted to
 * land on one side of that gap is a field that is invisible to one parser and
 * present in the other. Non ASCII names are refused before they reach here, and
 * this mapping means the refusal is not the only thing standing between the two
 * behaviours.
 */
export function asciiLowerCase(name: string): string {
  let out = '';
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    out += code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 0x20) : name.charAt(i);
  }
  return out;
}

/** tchar per RFC 9110, as a lookup rather than a regular expression. */
const TCHAR = new Set<number>();
for (const ch of "!#$%&'*+-.^_`|~") TCHAR.add(ch.charCodeAt(0));
for (let c = 0x30; c <= 0x39; c += 1) TCHAR.add(c);
for (let c = 0x41; c <= 0x5a; c += 1) TCHAR.add(c);
for (let c = 0x61; c <= 0x7a; c += 1) TCHAR.add(c);

export function isTokenChar(code: number): boolean {
  return TCHAR.has(code);
}

export function isToken(text: string): boolean {
  if (text.length === 0) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (!isTokenChar(text.charCodeAt(i))) return false;
  }
  return true;
}

/** Strip optional whitespace, which in this grammar means spaces and tabs only. */
export function trimOws(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const code = value.charCodeAt(start);
    if (code !== SP && code !== HTAB) break;
    start += 1;
  }
  while (end > start) {
    const code = value.charCodeAt(end - 1);
    if (code !== SP && code !== HTAB) break;
    end -= 1;
  }
  return value.slice(start, end);
}

export interface SplitResult {
  /** Field lines, up to but not including the empty line that ends the block. */
  readonly lines: readonly SourceLine[];
  /** Offset just past the empty line, or null when the block was not terminated. */
  readonly bodyOffset: number | null;
}

/**
 * Split the block into lines, refusing every terminator that peers disagree
 * about.
 *
 * The disagreement is not hypothetical. A bare LF is accepted as a terminator
 * by most servers and rejected by some, and a bare CR is treated as a
 * terminator by a handful while the specification says it is an ordinary byte
 * inside the value. Either one lets a field line be simultaneously a field and
 * part of somebody else's value, which is a whole extra header set hiding in
 * one block.
 */
export function splitLines(block: string, limits: ScanLimits): SplitResult {
  const lines: SourceLine[] = [];
  let lineStart = 0;
  let index = 0;
  let i = 0;

  const push = (end: number, terminator: SourceLine['terminator']): void => {
    lines.push({ text: block.slice(lineStart, end), index, offset: lineStart, terminator });
    index += 1;
  };

  while (i < block.length) {
    const code = block.charCodeAt(i);
    if (code === CR) {
      // charCodeAt past the end returns NaN, so a trailing CR lands here too,
      // which is the correct outcome: an unterminated CR is not a line ending.
      if (block.charCodeAt(i + 1) !== LF) throw bareCarriageReturn(index, i);
      push(i, 'crlf');
      i += 2;
      lineStart = i;
      continue;
    }
    if (code === LF) {
      if (!limits.allowBareLineFeed) throw bareLineFeed(index, i);
      push(i, 'lf');
      i += 1;
      lineStart = i;
      continue;
    }
    i += 1;
  }
  if (lineStart < block.length) push(block.length, 'none');

  const blank = lines.findIndex((line) => line.text.length === 0);
  if (blank === -1) {
    for (const line of lines) {
      if (line.text.length > limits.maxLineLength) {
        throw lineTooLong(line.index, line.offset, line.text.length, limits.maxLineLength);
      }
    }
    return { lines, bodyOffset: null };
  }

  // findIndex guarantees this entry exists; the check is here because
  // noUncheckedIndexedAccess is on and a non null assertion would be a lie
  // that survives a later refactor.
  const terminator = lines[blank];
  if (terminator === undefined) return { lines, bodyOffset: null };
  const bodyOffset = terminator.offset + (terminator.terminator === 'crlf' ? 2 : terminator.terminator === 'lf' ? 1 : 0);
  if (bodyOffset < block.length) throw trailingData(bodyOffset, terminator.index);

  const kept = lines.slice(0, blank);
  for (const line of kept) {
    if (line.text.length > limits.maxLineLength) {
      throw lineTooLong(line.index, line.offset, line.text.length, limits.maxLineLength);
    }
  }
  return { lines: kept, bodyOffset };
}

/**
 * Turn field lines into field occurrences.
 *
 * The continuation line is the case worth staring at. A value may span lines,
 * so the naive splitter, which takes each line and cuts it at its first colon,
 * reads a continuation line such as "\tContent-Length: 5" as a field whose name
 * is "\tContent-Length". One implementation trims the name and now has a real
 * Content-Length field that the sender never sent as a field; another rejects
 * the name because a field name cannot contain whitespace. Both are defensible
 * and they disagree about the body length, which is the whole problem. Line
 * folding was removed from HTTP/1.1 precisely because of this, so the fold is
 * refused rather than joined: joining it would be a third behaviour, and a
 * third behaviour does not help anybody agree.
 */
export function parseFields(lines: readonly SourceLine[]): HeaderField[] {
  const fields: HeaderField[] = [];

  for (const line of lines) {
    const text = line.text;
    const first = text.charCodeAt(0);

    if (first === SP || first === HTAB) {
      const previous = fields[fields.length - 1];
      if (previous === undefined) throw foldWithoutField(line.index, line.offset, text);
      throw foldedFieldLine(line.index, line.offset, text, previous.name);
    }

    const colon = text.indexOf(':');
    if (colon === -1) throw missingColon(line.index, line.offset, text);
    if (colon === 0) throw emptyFieldName(line.index, line.offset, text);

    const name = text.slice(0, colon);
    const lastNameChar = name.charCodeAt(name.length - 1);
    if (lastNameChar === SP || lastNameChar === HTAB) {
      throw whitespaceBeforeColon(line.index, line.offset, name);
    }
    for (let i = 0; i < name.length; i += 1) {
      const code = name.charCodeAt(i);
      if (code > 0x7f) throw nonAsciiFieldName(line.index, line.offset, name, i);
      if (!isTokenChar(code)) throw nonTokenFieldName(line.index, line.offset, name, i);
    }

    const rawValue = text.slice(colon + 1);
    for (let i = 0; i < rawValue.length; i += 1) {
      const code = rawValue.charCodeAt(i);
      // HTAB is legal inside a value; every other C0 control and DEL is not.
      if (code === HTAB) continue;
      if (code < SP || code === DEL) {
        throw controlInFieldValue(line.index, line.offset, name, rawValue, i);
      }
    }

    fields.push({
      name,
      foldedName: asciiLowerCase(name),
      value: trimOws(rawValue),
      rawValue,
      line: line.index,
      offset: line.offset,
    });
  }

  return fields;
}

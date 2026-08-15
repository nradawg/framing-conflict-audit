/**
 * These tests exist to make the naive implementation visibly wrong.
 *
 * Each one builds the obvious version of the thing this module does, runs it on
 * the same input, and asserts the answer it produces. The assertion is not that
 * the naive version throws. It is that the naive version returns a confident,
 * ordinary looking answer, and that the answer is one of two the block
 * describes. That is the whole failure mode: nothing errors, the two ends of
 * the connection simply cut the byte stream in different places.
 */

import { describe, expect, it } from 'vitest';
import { auditFraming, tryAuditFraming } from '../src/index.js';
import { block, refusal } from './helpers.js';

/** The header map every codebase writes on the first day. */
function naiveHeaderMap(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of raw.split('\r\n')) {
    if (line.length === 0) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    map[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return map;
}

/** The same map, with the case folding somebody adds in the second week. */
function naiveFoldedMap(raw: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const [name, value] of Object.entries(naiveHeaderMap(raw))) {
    map[name.toLowerCase()] = value;
  }
  return map;
}

describe('last wins destroys the evidence before the audit runs', () => {
  const raw = block('Host: a.test', 'Content-Length: 42', 'Content-Length: 43');

  it('leaves the naive map holding one length that no peer agreed on', () => {
    const map = naiveHeaderMap(raw);
    expect(map['Content-Length']).toBe('43');
    expect(Object.keys(map)).toHaveLength(2);
  });

  it('makes the naive audit report agreement it manufactured itself', () => {
    const map = naiveHeaderMap(raw);
    const lengths = Object.entries(map).filter(([name]) => name === 'Content-Length');
    expect(lengths).toHaveLength(1);
  });

  it('refuses the same block and names both byte counts', () => {
    const error = refusal(() => auditFraming(raw));
    expect(error.code).toBe('conflictingLengths');
    expect(error.message).toContain('42');
    expect(error.message).toContain('43');
    expect(error.details.readings?.map((reading) => reading.bytes)).toEqual([42, 43]);
  });

  it('keeps both occurrences in the verdict when they agree, so the check is possible at all', () => {
    const verdict = auditFraming(block('Content-Length: 42', 'Content-Length: 42'));
    const occurrences = verdict.fields.filter((field) => field.foldedName === 'content-length');
    expect(occurrences.map((field) => field.line)).toEqual([0, 1]);
  });
});

describe('keying duplicate detection on the raw name misses the case variant', () => {
  const raw = block('Content-Length: 42', 'content-length: 43');

  it('gives the naive map two separate keys, so neither looks like a duplicate', () => {
    const map = naiveHeaderMap(raw);
    expect(Object.keys(map).sort()).toEqual(['Content-Length', 'content-length']);
    expect(map['Content-Length']).toBe('42');
    expect(map['content-length']).toBe('43');
  });

  it('collapses to the second value once case folding is added, still with no error', () => {
    expect(naiveFoldedMap(raw)['content-length']).toBe('43');
  });

  it('refuses the block, because the two spellings are one field', () => {
    const error = refusal(() => auditFraming(raw));
    expect(error.code).toBe('conflictingLengths');
  });

  it('also refuses the uppercase spelling against the mixed case one', () => {
    const error = refusal(() => auditFraming(block('CONTENT-LENGTH: 8', 'Content-Length: 9')));
    expect(error.code).toBe('conflictingLengths');
  });
});

describe('a continuation line invents a field whose name begins with a space', () => {
  const raw = block('Host: a.test', 'X-Note: nothing to see here', ' Content-Length: 5');

  it('makes the naive splitter produce a field named with a leading space', () => {
    const map = naiveHeaderMap(raw);
    expect(Object.keys(map)).toContain('Content-Length');
    expect(map['Content-Length']).toBe('5');
  });

  it('produces a Content-Length that the sender never sent as a field', () => {
    // The trim inside the naive map is what does the damage: the line is a
    // continuation of X-Note, and trimming turns the fragment into a header.
    const map = naiveHeaderMap(raw);
    expect(map['X-Note']).toBe('nothing to see here');
    expect(map['Content-Length']).toBeDefined();
  });

  it('refuses the block rather than choosing between the two readings', () => {
    const error = refusal(() => auditFraming(raw));
    expect(error.code).toBe('foldedFieldLine');
    expect(error.message).toContain('begins with whitespace');
  });

  it('refuses a continuation line even when it looks entirely harmless', () => {
    const error = refusal(() => auditFraming(block('X-Note: hello', '\tthere')));
    expect(error.code).toBe('foldedFieldLine');
  });
});

describe('lenient length parsing produces byte counts that disagree', () => {
  it('shows a digit scanner and this module disagreeing about a trailing suffix', () => {
    const value = '42abc';
    expect(parseInt(value, 10)).toBe(42);
    const error = refusal(() => auditFraming(block(`Content-Length: ${value}`)));
    expect(error.code).toBe('malformedLength');
  });

  it('shows coercion and a digit scanner disagreeing about a hexadecimal prefix', () => {
    const value = '0x2A';
    expect(Number(value)).toBe(42);
    expect(parseInt(value, 10)).toBe(0);
    const error = refusal(() => auditFraming(block(`Content-Length: ${value}`)));
    expect(error.details.readings?.filter((reading) => reading.bytes !== null)).toHaveLength(2);
  });

  it('shows coercion turning an absent length into a zero length body', () => {
    expect(Number('')).toBe(0);
    const outcome = tryAuditFraming(block('Content-Length:'));
    expect(outcome.ok).toBe(false);
  });

  it('shows a leading plus surviving both convenient parsers', () => {
    expect(Number('+42')).toBe(42);
    expect(parseInt('+42', 10)).toBe(42);
    const error = refusal(() => auditFraming(block('Content-Length: +42')));
    expect(error.code).toBe('malformedLength');
  });

  it('shows an integer wider than a JavaScript number rounding to a different length', () => {
    const value = '9007199254740993';
    expect(Number(value)).toBe(9007199254740992);
    expect(String(Number(value))).not.toBe(value);
    const error = refusal(() => auditFraming(block(`Content-Length: ${value}`)));
    expect(error.code).toBe('lengthOverflow');
  });

  it('does not refuse the list form, because agreeing elements assign one byte count', () => {
    expect(Number('42, 42')).toBeNaN();
    expect(auditFraming(block('Content-Length: 42, 42')).contentLength).toBe(42);
  });
});

describe('the classic smuggling shapes', () => {
  it('refuses Content-Length together with chunked framing', () => {
    const error = refusal(() =>
      auditFraming(block('Host: a.test', 'Content-Length: 6', 'Transfer-Encoding: chunked')),
    );
    expect(error.code).toBe('lengthAndTransferEncoding');
    const bytes = error.details.readings?.map((reading) => reading.bytes);
    expect(bytes).toEqual([null, 6]);
  });

  it('refuses a Transfer-Encoding hidden behind a space before the colon', () => {
    const error = refusal(() =>
      auditFraming(block('Host: a.test', 'Content-Length: 6', 'Transfer-Encoding : chunked')),
    );
    expect(error.code).toBe('whitespaceBeforeColon');
  });

  it('shows the naive map accepting that same line as a real Transfer-Encoding', () => {
    const raw = block('Content-Length: 6', 'Transfer-Encoding : chunked');
    expect(naiveHeaderMap(raw)['Transfer-Encoding']).toBe('chunked');
  });

  it('refuses a second framing field hidden behind a bare carriage return', () => {
    const error = refusal(() => auditFraming('Content-Length: 6\rTransfer-Encoding: chunked\r\n'));
    expect(error.code).toBe('bareCarriageReturn');
  });

  it('shows a bare carriage return hiding a whole field from a CRLF splitter', () => {
    const raw = 'Content-Length: 6\rTransfer-Encoding: chunked\r\n';
    const map = naiveHeaderMap(raw);
    expect(map['Transfer-Encoding']).toBeUndefined();
    expect(map['Content-Length']).toBe('6\rTransfer-Encoding: chunked');
  });

  it('refuses a second framing field hidden behind a bare line feed', () => {
    const error = refusal(() => auditFraming('Content-Length: 6\nTransfer-Encoding: chunked\r\n'));
    expect(error.code).toBe('bareLineFeed');
  });

  it('refuses a chunked coding that is not applied last', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: chunked, identity')));
    expect(['chunkedNotFinal', 'obsoleteIdentityCoding']).toContain(error.code);
  });
});

describe('the verdict never hands back a map', () => {
  it('exposes occurrences as an ordered list, duplicates included', () => {
    const verdict = auditFraming(block('X-Trace: a', 'X-Trace: b', 'X-Trace: c'));
    expect(Array.isArray(verdict.fields)).toBe(true);
    expect(verdict.fields.map((field) => field.value)).toEqual(['a', 'b', 'c']);
  });

  it('records the original spelling of every occurrence alongside the folded one', () => {
    const verdict = auditFraming(block('X-Trace: a', 'x-TRACE: a'));
    expect(verdict.fields.map((field) => field.name)).toEqual(['X-Trace', 'x-TRACE']);
    expect(verdict.fields.map((field) => field.foldedName)).toEqual(['x-trace', 'x-trace']);
  });
});

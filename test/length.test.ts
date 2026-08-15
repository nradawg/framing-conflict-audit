import { describe, expect, it } from 'vitest';
import { auditFraming, isDigitRun, lengthReadings, strictLength } from '../src/index.js';
import { block, refusal } from './helpers.js';

function bytesOf(value: string): (number | null)[] {
  return lengthReadings(value).map((reading) => reading.bytes);
}

describe('the strict grammar', () => {
  it('accepts a plain run of digits', () => {
    expect(strictLength('42')).toEqual({ kind: 'ok', bytes: 42 });
    expect(strictLength('0')).toEqual({ kind: 'ok', bytes: 0 });
  });

  it('accepts leading zeros, which every parser reads the same way', () => {
    expect(strictLength('007')).toEqual({ kind: 'ok', bytes: 7 });
    const verdict = auditFraming(block('Content-Length: 007'));
    expect(verdict.contentLength).toBe(7);
  });

  it('rejects a trailing suffix that a digit scanner would accept', () => {
    expect(strictLength('42abc').kind).toBe('malformed');
  });

  it('rejects a hexadecimal prefix that numeric coercion would accept', () => {
    expect(strictLength('0x2A').kind).toBe('malformed');
  });

  it('rejects a leading plus that both parseInt and coercion would accept', () => {
    expect(strictLength('+42').kind).toBe('malformed');
  });

  it('rejects the empty value that numeric coercion reads as zero', () => {
    expect(Number('')).toBe(0);
    expect(strictLength('').kind).toBe('malformed');
  });

  it('rejects exponent notation', () => {
    expect(strictLength('4.2e1').kind).toBe('malformed');
  });

  it('rejects unicode digits that are not ASCII digits', () => {
    expect(isDigitRun('\uFF14\uFF12')).toBe(false);
    expect(strictLength('\uFF14\uFF12').kind).toBe('malformed');
  });

  it('accepts the largest length a JavaScript number holds exactly', () => {
    expect(strictLength('9007199254740991')).toEqual({ kind: 'ok', bytes: 9007199254740991 });
  });

  it('reports overflow for a length one above that, rather than rounding it', () => {
    expect(Number('9007199254740993')).toBe(9007199254740992);
    expect(strictLength('9007199254740993').kind).toBe('overflow');
  });
});

describe('the readings a value produces', () => {
  it('shows a trailing suffix framing 42 bytes for a scanner and nothing for coercion', () => {
    expect(bytesOf('42abc')).toContain(42);
    expect(lengthReadings('42abc').some((reading) => reading.note.includes('NaN'))).toBe(true);
  });

  it('shows a hexadecimal prefix framing two different byte counts', () => {
    const counts = bytesOf('0x2A').filter((value): value is number => value !== null);
    expect(counts).toContain(42);
    expect(counts).toContain(0);
    expect(new Set(counts).size).toBeGreaterThan(1);
  });

  it('shows the empty value framing a zero length body under coercion', () => {
    expect(bytesOf('')).toContain(0);
  });

  it('shows exponent notation splitting parseInt from coercion', () => {
    const counts = bytesOf('4.2e1').filter((value): value is number => value !== null);
    expect(counts).toContain(42);
    expect(counts).toContain(4);
  });

  it('always ends with the strict reading, which refuses', () => {
    const readings = lengthReadings('+42');
    const last = readings[readings.length - 1];
    expect(last?.note).toContain('refuses');
    expect(last?.bytes).toBeNull();
  });

  it('collapses to a single reading when every rule agrees', () => {
    expect(lengthReadings('42')).toHaveLength(1);
    expect(lengthReadings('42')[0]?.bytes).toBe(42);
  });
});

describe('Content-Length through the audit', () => {
  it('refuses a trailing suffix and names the byte count a scanner would use', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42abc')));
    expect(error.code).toBe('malformedLength');
    expect(error.message).toContain('42 bytes');
    expect(error.details.readings?.some((reading) => reading.bytes === 42)).toBe(true);
  });

  it('refuses a hexadecimal prefix', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 0x2A')));
    expect(error.code).toBe('malformedLength');
  });

  it('refuses a leading plus', () => {
    const error = refusal(() => auditFraming(block('Content-Length: +42')));
    expect(error.code).toBe('malformedLength');
  });

  it('refuses an empty Content-Length instead of framing a zero length body', () => {
    const error = refusal(() => auditFraming(block('Content-Length:')));
    expect(error.code).toBe('malformedLength');
    expect(error.details.readings?.some((reading) => reading.bytes === 0)).toBe(true);
  });

  it('refuses an inner space, which no amount of trimming makes into one number', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 4 2')));
    expect(error.code).toBe('malformedLength');
  });

  it('refuses a length that cannot be represented exactly', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 9007199254740993')));
    expect(error.code).toBe('lengthOverflow');
    expect(error.message).toContain('9007199254740992');
  });
});

describe('the comma separated list form', () => {
  it('accepts a list whose elements all agree', () => {
    const verdict = auditFraming(block('Content-Length: 42, 42, 42'));
    expect(verdict.contentLength).toBe(42);
  });

  it('refuses a list whose elements disagree', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42, 43')));
    expect(error.code).toBe('conflictingLengths');
    expect(error.message).toContain('carries a list whose elements disagree');
  });

  it('refuses an empty element at the end of the list', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42,')));
    expect(error.code).toBe('emptyLengthElement');
  });

  it('refuses an empty element in the middle of the list', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42,,42')));
    expect(error.code).toBe('emptyLengthElement');
  });

  it('refuses a malformed element even when another element is well formed', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42, 42abc')));
    expect(error.code).toBe('malformedLength');
  });
});

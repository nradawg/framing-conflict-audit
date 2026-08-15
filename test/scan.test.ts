import { describe, expect, it } from 'vitest';
import { asciiLowerCase, auditFraming, isToken, trimOws } from '../src/index.js';
import { block, closedBlock, refusal } from './helpers.js';

describe('line termination', () => {
  it('accepts a CRLF terminated block', () => {
    const verdict = auditFraming(block('Host: example.test', 'Content-Length: 5'));
    expect(verdict.fields).toHaveLength(2);
    expect(verdict.framing).toEqual({ kind: 'length', bytes: 5 });
  });

  it('accepts a final line with no terminator at all', () => {
    const verdict = auditFraming('Content-Length: 5');
    expect(verdict.contentLength).toBe(5);
    expect(verdict.bodyOffset).toBeNull();
  });

  it('refuses a bare line feed by default', () => {
    const error = refusal(() => auditFraming('Host: a\nContent-Length: 5\r\n'));
    expect(error.code).toBe('bareLineFeed');
    expect(error.details.offset).toBe(7);
  });

  it('accepts a bare line feed when the caller opts in', () => {
    const verdict = auditFraming('Host: a\nContent-Length: 5\n', { allowBareLineFeed: true });
    expect(verdict.contentLength).toBe(5);
  });

  it('refuses a bare carriage return even when bare line feeds are allowed', () => {
    const error = refusal(() =>
      auditFraming('Content-Length: 5\rContent-Length: 6\n', { allowBareLineFeed: true }),
    );
    expect(error.code).toBe('bareCarriageReturn');
  });

  it('refuses a carriage return at the very end of the input', () => {
    const error = refusal(() => auditFraming('Host: a\r'));
    expect(error.code).toBe('bareCarriageReturn');
  });

  it('reports the offset just past the empty line that closes the block', () => {
    const verdict = auditFraming(closedBlock('Host: a'));
    expect(verdict.bodyOffset).toBe(11);
  });

  it('refuses bytes after the empty line rather than treating them as fields', () => {
    const error = refusal(() => auditFraming(`${closedBlock('Host: a')}Content-Length: 99`));
    expect(error.code).toBe('trailingData');
    expect(error.details.offset).toBe(11);
  });

  it('treats an empty input as a block with no fields', () => {
    const verdict = auditFraming('');
    expect(verdict.fields).toEqual([]);
    expect(verdict.framing).toEqual({ kind: 'length', bytes: 0 });
  });

  it('treats a lone empty line as a closed block with no fields', () => {
    const verdict = auditFraming('\r\n');
    expect(verdict.fields).toEqual([]);
    expect(verdict.bodyOffset).toBe(2);
  });
});

describe('continuation lines', () => {
  it('refuses a folded line and names the field it would have continued', () => {
    const error = refusal(() => auditFraming(block('X-Note: hello', ' world')));
    expect(error.code).toBe('foldedFieldLine');
    expect(error.details.field).toBe('X-Note');
  });

  it('refuses a folded line that a naive splitter would read as its own field', () => {
    const error = refusal(() => auditFraming(block('X-Note: hello', '\tContent-Length: 5')));
    expect(error.code).toBe('foldedFieldLine');
    expect(error.message).toContain('"\\tContent-Length"');
    expect(error.message).toContain('begins with whitespace');
  });

  it('refuses a fold on the very first line, where there is nothing to continue', () => {
    const error = refusal(() => auditFraming(block(' Content-Length: 5')));
    expect(error.code).toBe('foldWithoutField');
  });
});

describe('field line syntax', () => {
  it('refuses whitespace between the field name and its colon', () => {
    const error = refusal(() => auditFraming(block('Content-Length : 5')));
    expect(error.code).toBe('whitespaceBeforeColon');
    // The name is reported exactly as received, trailing space included, so the
    // reader can see the byte that a trimming proxy would have removed.
    expect(error.details.field).toBe('Content-Length ');
  });

  it('refuses a tab between the field name and its colon', () => {
    const error = refusal(() => auditFraming(block('Content-Length\t: 5')));
    expect(error.code).toBe('whitespaceBeforeColon');
  });

  it('refuses a line with no colon', () => {
    const error = refusal(() => auditFraming(block('Host: a', 'GET /admin HTTP/1.1')));
    expect(error.code).toBe('missingColon');
  });

  it('refuses a line that starts with its colon', () => {
    const error = refusal(() => auditFraming(block(': 5')));
    expect(error.code).toBe('emptyFieldName');
  });

  it('refuses a non token character inside a field name', () => {
    const error = refusal(() => auditFraming(block('Con tent-Length: 5')));
    expect(error.code).toBe('nonTokenFieldName');
  });

  it('refuses a non ASCII field name that Unicode case folding would alias', () => {
    // U+212A KELVIN SIGN lowercases to "k" under String.prototype.toLowerCase.
    const error = refusal(() => auditFraming(block('\u212Aeep-Alive: timeout=5')));
    expect(error.code).toBe('nonAsciiFieldName');
  });

  it('folds case with an ASCII only mapping, so the Kelvin sign does not alias k', () => {
    expect('\u212Aeep-Alive'.toLowerCase()).toBe('keep-alive');
    expect(asciiLowerCase('\u212Aeep-Alive')).not.toBe('keep-alive');
    expect(asciiLowerCase('Content-Length')).toBe('content-length');
  });

  it('refuses a NUL inside a field value and says why it matters', () => {
    const error = refusal(() => auditFraming(block('X-Name: report\u0000.txt')));
    expect(error.code).toBe('controlInFieldValue');
    expect(error.message).toContain('truncates the value');
  });

  it('refuses DEL inside a field value', () => {
    const error = refusal(() => auditFraming(block('X-Name: a\u007Fb')));
    expect(error.code).toBe('controlInFieldValue');
  });

  it('keeps a horizontal tab inside a field value', () => {
    const verdict = auditFraming(block('X-Name: a\tb'));
    expect(verdict.fields[0]?.value).toBe('a\tb');
  });

  it('trims spaces and tabs from both ends of a value but nothing else', () => {
    const verdict = auditFraming(block('X-Name: \t  spaced value \t '));
    expect(verdict.fields[0]?.value).toBe('spaced value');
    expect(verdict.fields[0]?.rawValue).toBe(' \t  spaced value \t ');
  });

  it('accepts a value that is empty after trimming', () => {
    const verdict = auditFraming(block('X-Name:   '));
    expect(verdict.fields[0]?.value).toBe('');
  });

  it('accepts every punctuation character that the token grammar allows', () => {
    const verdict = auditFraming(block("!#$%&'*+-.^_`|~x9: ok"));
    expect(verdict.fields[0]?.name).toBe("!#$%&'*+-.^_`|~x9");
  });
});

describe('exported string helpers', () => {
  it('recognises tokens and rejects the empty string', () => {
    expect(isToken('chunked')).toBe(true);
    expect(isToken('')).toBe(false);
    expect(isToken('chunked ')).toBe(false);
    expect(isToken('"chunked"')).toBe(false);
  });

  it('trims only spaces and tabs', () => {
    expect(trimOws('  a  ')).toBe('a');
    expect(trimOws('\t\ta\t')).toBe('a');
    expect(trimOws('a')).toBe('a');
    expect(trimOws('   ')).toBe('');
  });
});

describe('byte input', () => {
  it('audits a Uint8Array and reports byte offsets', () => {
    const bytes = new TextEncoder().encode(block('Host: a', 'Content-Length: 12'));
    const verdict = auditFraming(bytes);
    expect(verdict.contentLength).toBe(12);
    expect(verdict.fields[1]?.offset).toBe(9);
  });

  it('refuses a non ASCII byte in a field name from byte input', () => {
    const bytes = new TextEncoder().encode(block('Cont\u00E9nt-Length: 5'));
    const error = refusal(() => auditFraming(bytes));
    expect(error.code).toBe('nonAsciiFieldName');
  });
});

describe('size limits', () => {
  it('refuses a field line over the configured limit', () => {
    const error = refusal(() => auditFraming(block(`X-Pad: ${'a'.repeat(50)}`), { maxLineLength: 20 }));
    expect(error.code).toBe('lineTooLong');
  });

  it('refuses a block with more field lines than the configured limit', () => {
    const lines = Array.from({ length: 10 }, (_unused, index) => `X-Pad-${index}: v`);
    const error = refusal(() => auditFraming(block(...lines), { maxFields: 5 }));
    expect(error.code).toBe('tooManyFields');
  });
});

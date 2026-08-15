import { describe, expect, it } from 'vitest';
import { auditFraming, fieldsNamed, readSingleValue, tryAuditFraming } from '../src/index.js';
import { block, refusal } from './helpers.js';

describe('framing with no framing fields', () => {
  it('gives a request with no framing fields an empty body', () => {
    const verdict = auditFraming(block('Host: example.test'));
    expect(verdict.framing).toEqual({ kind: 'length', bytes: 0 });
    expect(verdict.contentLength).toBeNull();
    expect(verdict.transferCodings).toBeNull();
  });

  it('reads a response with no framing fields until the connection closes', () => {
    const verdict = auditFraming(block('Server: test'), { messageKind: 'response' });
    expect(verdict.framing).toEqual({ kind: 'untilClose' });
  });
});

describe('Content-Length occurrences', () => {
  it('frames the body when one length is present', () => {
    const verdict = auditFraming(block('Content-Length: 12'));
    expect(verdict.framing).toEqual({ kind: 'length', bytes: 12 });
  });

  it('accepts two occurrences that agree and keeps both in the verdict', () => {
    const verdict = auditFraming(block('Content-Length: 42', 'Content-Length: 42'));
    expect(verdict.contentLength).toBe(42);
    expect(fieldsNamed(verdict, 'content-length')).toHaveLength(2);
    expect(verdict.repeatedFields).toContain('content-length');
  });

  it('refuses two occurrences that disagree', () => {
    const error = refusal(() => auditFraming(block('Content-Length: 42', 'Content-Length: 43')));
    expect(error.code).toBe('conflictingLengths');
    expect(error.details.readings?.map((reading) => reading.bytes)).toEqual([42, 43]);
  });

  it('refuses agreeing occurrences when the caller asks it to', () => {
    const error = refusal(() =>
      auditFraming(block('Content-Length: 42', 'Content-Length: 42'), {
        rejectDuplicateContentLength: true,
      }),
    );
    expect(error.code).toBe('duplicateContentLength');
  });

  it('names the first and the last line in the conflicting readings', () => {
    const error = refusal(() =>
      auditFraming(block('Host: a', 'Content-Length: 8', 'X-Pad: p', 'Content-Length: 9')),
    );
    expect(error.details.readings?.[0]?.parser).toContain('line 2');
    expect(error.details.readings?.[1]?.parser).toContain('line 4');
  });
});

describe('Transfer-Encoding', () => {
  it('frames a chunked body', () => {
    const verdict = auditFraming(block('Transfer-Encoding: chunked'));
    expect(verdict.framing).toEqual({ kind: 'chunked' });
    expect(verdict.transferCodings).toEqual(['chunked']);
  });

  it('accepts a coding applied before chunked', () => {
    const verdict = auditFraming(block('Transfer-Encoding: gzip, chunked'));
    expect(verdict.framing).toEqual({ kind: 'chunked' });
    expect(verdict.transferCodings).toEqual(['gzip', 'chunked']);
  });

  it('combines two Transfer-Encoding lines into one ordered list', () => {
    const verdict = auditFraming(block('Transfer-Encoding: gzip', 'Transfer-Encoding: chunked'));
    expect(verdict.transferCodings).toEqual(['gzip', 'chunked']);
    expect(verdict.framing).toEqual({ kind: 'chunked' });
  });

  it('folds the case of a coding name', () => {
    const verdict = auditFraming(block('Transfer-Encoding: CHUNKED'));
    expect(verdict.transferCodings).toEqual(['chunked']);
  });

  it('ignores parameters after a semicolon but still requires a token name', () => {
    const verdict = auditFraming(block('Transfer-Encoding: chunked;q=1'));
    expect(verdict.framing).toEqual({ kind: 'chunked' });
  });

  it('refuses chunked applied before another coding', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: chunked, gzip')));
    expect(error.code).toBe('chunkedNotFinal');
  });

  it('refuses chunked named twice', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: chunked, chunked')));
    expect(error.code).toBe('repeatedChunked');
  });

  it('refuses the obsolete identity coding', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: identity')));
    expect(error.code).toBe('obsoleteIdentityCoding');
  });

  it('refuses an empty Transfer-Encoding value', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding:')));
    expect(error.code).toBe('emptyTransferEncoding');
  });

  it('refuses an empty element inside a Transfer-Encoding list', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: gzip,,chunked')));
    expect(error.code).toBe('emptyTransferEncoding');
  });

  it('refuses a quoted coding name that is not a token', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: "chunked"')));
    expect(error.code).toBe('nonTokenTransferCoding');
  });

  it('refuses a request whose codings do not end in chunked', () => {
    const error = refusal(() => auditFraming(block('Transfer-Encoding: gzip')));
    expect(error.code).toBe('unterminatedTransferEncoding');
  });

  it('reads a response whose codings do not end in chunked until the connection closes', () => {
    const verdict = auditFraming(block('Transfer-Encoding: gzip'), { messageKind: 'response' });
    expect(verdict.framing).toEqual({ kind: 'untilClose' });
    expect(verdict.transferCodings).toEqual(['gzip']);
  });
});

describe('Content-Length together with Transfer-Encoding', () => {
  it('refuses the pair and names both readings', () => {
    const error = refusal(() =>
      auditFraming(block('Content-Length: 6', 'Transfer-Encoding: chunked')),
    );
    expect(error.code).toBe('lengthAndTransferEncoding');
    expect(error.details.readings).toHaveLength(2);
    expect(error.details.readings?.[1]?.bytes).toBe(6);
  });

  it('refuses the pair whichever order the fields arrive in', () => {
    const error = refusal(() =>
      auditFraming(block('Transfer-Encoding: chunked', 'Content-Length: 6')),
    );
    expect(error.code).toBe('lengthAndTransferEncoding');
  });

  it('refuses the pair for a response as well as a request', () => {
    const error = refusal(() =>
      auditFraming(block('Content-Length: 6', 'Transfer-Encoding: chunked'), {
        messageKind: 'response',
      }),
    );
    expect(error.code).toBe('lengthAndTransferEncoding');
  });

  it('refuses the pair even when the Transfer-Encoding is one no parser would apply', () => {
    const error = refusal(() =>
      auditFraming(block('Content-Length: 6', 'Transfer-Encoding: gzip')),
    );
    expect(error.code).toBe('lengthAndTransferEncoding');
  });
});

describe('Host', () => {
  it('refuses a request with two Host fields', () => {
    const error = refusal(() => auditFraming(block('Host: a.test', 'Host: b.test')));
    expect(error.code).toBe('duplicateHost');
  });

  it('does not apply the Host rule to a response', () => {
    const verdict = auditFraming(block('Host: a.test', 'Host: b.test'), { messageKind: 'response' });
    expect(fieldsNamed(verdict, 'Host')).toHaveLength(2);
  });
});

describe('reading fields out of a verdict', () => {
  it('matches names case insensitively', () => {
    const verdict = auditFraming(block('X-Trace: one', 'x-TRACE: one'));
    expect(fieldsNamed(verdict, 'X-Trace')).toHaveLength(2);
  });

  it('returns null for a field that is absent', () => {
    const verdict = auditFraming(block('Host: a'));
    expect(readSingleValue(verdict, 'X-Missing')).toBeNull();
  });

  it('returns the value when every occurrence agrees', () => {
    const verdict = auditFraming(block('X-Trace: one', 'X-Trace: one'));
    expect(readSingleValue(verdict, 'x-trace')).toBe('one');
  });

  it('refuses to pick a value when the occurrences disagree', () => {
    const verdict = auditFraming(block('X-Trace: one', 'X-Trace: two'));
    const error = refusal(() => readSingleValue(verdict, 'X-Trace'));
    expect(error.code).toBe('conflictingFieldValues');
    expect(error.message).toContain('"one"');
    expect(error.message).toContain('"two"');
  });
});

describe('the non throwing entry point', () => {
  it('reports success with the verdict', () => {
    const outcome = tryAuditFraming(block('Content-Length: 3'));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.verdict.contentLength).toBe(3);
  });

  it('reports a refusal with the error instead of throwing', () => {
    const outcome = tryAuditFraming(block('Content-Length: 1', 'Content-Length: 2'));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('conflictingLengths');
  });
});

describe('option validation', () => {
  it('refuses an unknown messageKind', () => {
    const error = refusal(() =>
      auditFraming(block('Host: a'), { messageKind: 'notification' as 'request' }),
    );
    expect(error.code).toBe('badOptions');
  });

  it('refuses a maxFields that bounds nothing', () => {
    const error = refusal(() => auditFraming(block('Host: a'), { maxFields: 0 }));
    expect(error.code).toBe('badOptions');
  });

  it('refuses a fractional maxLineLength', () => {
    const error = refusal(() => auditFraming(block('Host: a'), { maxLineLength: 12.5 }));
    expect(error.code).toBe('badOptions');
  });
});

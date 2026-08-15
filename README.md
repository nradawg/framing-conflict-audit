# framing-conflict-audit

Decide whether a received header block frames exactly one message, and refuse any block that two conforming parsers could read differently.

```ts
import { auditFraming, tryAuditFraming } from 'framing-conflict-audit';

const verdict = auditFraming(headerBytes, { messageKind: 'request' });

verdict.framing;        // { kind: 'length', bytes: 42 } | { kind: 'chunked' } | { kind: 'untilClose' }
verdict.contentLength;  // 42
verdict.fields;         // every occurrence, in order, nothing collapsed
verdict.bodyOffset;     // where the body starts, or null if the block was not closed

const outcome = tryAuditFraming(headerBytes);
if (!outcome.ok) {
  outcome.error.code;              // 'conflictingLengths'
  outcome.error.details.readings;  // [{ bytes: 42, ... }, { bytes: 43, ... }]
}
```

## The property is not that the headers parsed

Parsing succeeds on every input below. What fails is agreement about where the body ends, and a body boundary that two hops disagree about is not a parse error. It is a second request hiding inside the first one, sitting on the connection, waiting to be read as the start of the next message.

So the property is: **no two conforming parsers assign different byte counts to the body of this block.** That is a much stranger thing to check than whether the syntax was valid, and the obvious implementation cannot express it at all.

## The obvious implementation throws the evidence away

The natural representation of header fields is an object keyed by name, and building one is exactly where this is lost.

```ts
for (const line of raw.split('\r\n')) {
  const colon = line.indexOf(':');
  headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
}
```

Give that block two `Content-Length` lines, 42 and 43. It returns one length, 43, with no error. The audit that runs afterwards inspects a single unambiguous number and reports that the framing is fine. It is not reporting a fact about the message. It is reporting the agreement it just manufactured by discarding the other value. The question was asked after the evidence was gone.

Nothing in this module ever holds a map. Every occurrence survives scanning, in the order it was received, with the line it came from, and collapsing happens afterwards and in the open. When two occurrences disagree the refusal names both byte counts:

```
a parser that keeps the first value it sees, on line 2, frames a body of 42 bytes;
a parser that keeps the last value it sees, on line 4, which is what building a
plain object out of the field lines does without anybody choosing it, frames a
body of 43 bytes
```

Both peers proceed without error. They simply cut the byte stream in different places.

### Adding case folding fixes half of it and breaks the other half

Keying duplicate detection on the raw field name misses that `Content-Length` and `content-length` are one field, so the map above happily holds both under separate keys and neither looks like a duplicate. The fix is to fold the name, and the fix people reach for is `toLowerCase`, which introduces a second bug: it folds U+212A KELVIN SIGN onto the letter `k` and expands U+0130 into two code units. A name that no peer on the wire considers equal to a known header becomes equal to it here, and a name crafted to land on one side of that gap is a field that one parser sees and another does not.

This module refuses non ASCII field names outright and folds case with an ASCII only mapping, so the collision cannot be constructed even if the refusal were removed.

## Every convenient way to read the length reads a different length

The grammar for `Content-Length` is one or more ASCII digits. That is the whole grammar. Every convenient way to turn a string into a number in JavaScript accepts strictly more than that, and they do not accept the same extra things:

| value | `Number(v)` | `parseInt(v, 10)` | digits until a non digit | this module |
| --- | --- | --- | --- | --- |
| `42abc` | NaN | 42 | 42 | refused |
| `0x2A` | 42 | 0 | 0 | refused |
| `+42` | 42 | 42 | no digits | refused |
| `` (empty) | 0 | NaN | no digits | refused |
| `4.2e1` | 42 | 4 | 4 | refused |

Three of those rows produce two different non zero byte counts from one value. The empty row is the quietest of the lot: an empty `Content-Length` becomes a zero length body under numeric coercion, which is a perfectly ordinary looking request whose body is still on the wire. Dropping the radix does not help, it just moves the disagreement, because `parseInt('0x2A')` with no second argument infers hexadecimal and answers 42.

`lengthReadings()` computes that table for a specific value, and the refusal quotes it, so the log line names the byte counts involved instead of asserting that a conflict exists.

One more that only shows up at scale: `9007199254740993` is a valid run of digits, and converting it yields `9007199254740992`. A peer using 64 bit integers gets the value that was written. A body length off by one byte leaves a byte on the connection, and that byte is read as the start of another message. This module reports `lengthOverflow` rather than returning a number it cannot represent.

### The list form is legal, and only sometimes

RFC 9110 allows a recipient that received the field more than once to have combined the occurrences into a comma separated value, and says such a list is acceptable exactly when every element is the same. So `Content-Length: 42, 42` is legal and `Content-Length: 42, 43` is a conflict. A parser that reads the value as a single integer sees a malformed length where the specification sees agreement, which is a third answer nobody wanted. The list is split before anything is parsed, and the elements are compared.

## A field value spans lines, so a line is not a field

A splitter that keys on each line's first colon reads this:

```
X-Note: nothing to see here
 Content-Length: 5
```

as a field named `" Content-Length"`, whose name begins with a space. One implementation trims that name and now holds a real `Content-Length` header that the sender never sent as a field. Another rejects the name, because a field name cannot contain whitespace. Same block, two header sets, two body lengths.

RFC 9112 removed line folding from the protocol for this reason, and requires recipients of a request to reject it. This module refuses the fold rather than joining it, because joining would be a third behaviour and a third behaviour does not make anybody agree.

## The rest of what gets refused

- **Both `Content-Length` and `Transfer-Encoding`.** The specification resolves this on paper by saying `Transfer-Encoding` wins, and the resolution does not survive a chain of proxies, because a hop that does not implement chunked coding falls back to the length it understands.
- **A bare LF, and a bare CR anywhere.** Most servers accept a bare LF as a terminator, some reject the message, and a few treat a bare CR as a line break where the specification says it is an ordinary byte inside the value. `Content-Length: 6\rTransfer-Encoding: chunked` is one field to a CRLF splitter and two fields to the peer behind it. Bare LF is refused by default and can be enabled; bare CR has no option, because the split between parsers is total.
- **Whitespace between the field name and the colon.** A proxy that trims the name forwards a `Content-Length` that the origin behind it never sees as a field.
- **`chunked` that is not the final coding, `chunked` named twice, and the obsolete `identity` coding.** Each one is a body whose end two parsers locate differently.
- **A request whose `Transfer-Encoding` does not end in `chunked`.** A response in that state is read until the connection closes. A request has no such fallback, since the connection carries the next request.
- **More than one `Host` on a request**, which routes the same bytes to two different origins depending on which hop you ask.
- **Control characters in a value, non token characters in a name, and bytes after the empty line that closes the block.**

Every refusal is a `FramingConflictError` with a `code`, the line and offset it happened at, and a full sentence explaining what the two readings are and what to do about it.

## Beyond framing

`readSingleValue(verdict, name)` generalises the same rule to any field. It returns the value when every occurrence agrees and refuses when they do not, rather than silently returning the first or the last. For `Host` or `Authorization` or `X-Forwarded-For`, picking wrong has the same shape as a smuggled request: two hops act on two different values, and the check performed at one of them was about something the other never saw.

## Known limitations

**This audits the header section, not the message.** Pass the field lines, optionally terminated by the empty line. Bytes after that line are refused with the offset to slice at, because a `Content-Length` line inside a body must not be counted as a field. The start line is not parsed, so the HTTP version is not known here, which is why an absent `Host` is not an error even though HTTP/1.1 requires one.

**Chunked framing is validated, not decoded.** A verdict of `{ kind: 'chunked' }` says the header block unambiguously selects chunked framing. It says nothing about the chunk size lines that follow, which have their own ambiguities (leading zeros, chunk extensions, trailer fields) and are not in scope.

**Offsets are code unit indexes for string input.** Pass a `Uint8Array` and every offset in every error is a byte offset into the bytes you hold. Pass a string and the numbers only line up if you decoded ASCII.

**Duplicate framing fields that agree are accepted by default.** Two `Content-Length` lines both saying 42 assign the same byte count, so they do not violate the property this module enforces, and they are reported in `verdict.repeatedFields` rather than refused. Nothing legitimate emits the field twice, so set `rejectDuplicateContentLength` if you would rather hear about it.

**Leading zeros in a length are accepted.** `007` is within the grammar and every parser that reads digits gets 7 from it, so it creates no divergence to refuse.

**Transfer coding parameters are not interpreted.** Only the coding name in front of the semicolon decides framing. A parameter that some peer treats as significant is outside what this module models.

## Test

```bash
npm install
npm test   # 121 tests: duplicate lengths, case folded names, lenient number parsing, folds, smuggling shapes
```

The adversarial suite builds the naive header map alongside each case and asserts the answer it returns, so the failure being prevented is visible rather than described.

## License

MIT

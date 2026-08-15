import { FramingConflictError } from '../src/index.js';

/** Build a CRLF terminated header block from field lines. */
export function block(...lines: string[]): string {
  return lines.map((line) => `${line}\r\n`).join('');
}

/** Build a header block terminated by the empty line. */
export function closedBlock(...lines: string[]): string {
  return `${block(...lines)}\r\n`;
}

/** Run a call that is expected to refuse, and hand back the refusal. */
export function refusal(run: () => unknown): FramingConflictError {
  try {
    run();
  } catch (error) {
    if (error instanceof FramingConflictError) return error;
    throw error;
  }
  throw new Error('expected the call to refuse, but it returned normally');
}

/**
 * The errors of fbin's core: a code a caller can test, and a message for a person that says what
 * to do. The commands print the message; a program reads the code.
 */

export const BinErrorCode = Object.freeze({
  /** An option or a name the core cannot act on. */
  INVALID: 'BIN_INVALID',
  /** A source file, a binary or a record that is not there. */
  NOT_FOUND: 'BIN_NOT_FOUND',
  /** A binary of that name is installed and the call did not say to replace it. */
  EXISTS: 'BIN_EXISTS',
  /** No Bun to compile with. */
  NO_BUN: 'BIN_NO_BUN',
  /** bun build --compile failed. */
  COMPILE_FAILED: 'BIN_COMPILE_FAILED',
  /** A macOS binary whose signature does not match its content: Apple silicon would kill it. */
  SIGNATURE: 'BIN_SIGNATURE',
  /** Something of the system refused (a file, PowerShell). */
  FAILED: 'BIN_FAILED'
});

export class BinError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'BinError';
    this.code = code;
    if (details) this.details = details;
  }
}

export const fail = (code, message, details) => {
  throw new BinError(code, message, details);
};

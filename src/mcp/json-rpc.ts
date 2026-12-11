/**
 * A JSON-RPC 2.0 error answered in place of a result: an unknown method or
 * tool, or params the method cannot use. Tool failures are not this: they are
 * results with `isError`, so the model can read them and try again.
 */
export class JsonRpcError extends Error {
  static readonly PARSE_ERROR = -32700;
  static readonly INVALID_REQUEST = -32600;
  static readonly METHOD_NOT_FOUND = -32601;
  static readonly INVALID_PARAMS = -32602;
  static readonly INTERNAL_ERROR = -32603;

  constructor(
    readonly code: number,
    message: string,
    readonly data: unknown = undefined,
  ) {
    super(message);
  }

  toError(): { code: number; message: string; data?: unknown } {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

/** A tool call that cannot be done; its message goes back to the model as an error result. */
export class ToolError extends Error {}

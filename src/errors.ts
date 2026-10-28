export class CommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly nextCommand?: string | null,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export function errorDetails(error: unknown, fallback: string | null = null) {
  const value = error as Partial<CommandError> & { cause?: { code?: unknown } };
  return {
    code:
      typeof value?.code === "string"
        ? value.code
        : typeof value?.cause?.code === "string"
          ? value.cause.code
          : error instanceof SyntaxError
            ? "INVALID_ARGUMENT"
            : "CLI_ERROR",
    message: error instanceof Error ? error.message : String(error),
    nextCommand: value?.nextCommand ?? fallback,
    ...(value?.data === undefined ? {} : { data: value.data }),
  };
}

export function displayError(
  error: unknown,
  raw = false,
  fallback: string | null = null,
) {
  const detail = errorDetails(error, fallback);
  return !raw && detail.message.length > 2048
    ? {
        ...detail,
        message:
          detail.message.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, "") +
          "\n…\n" +
          detail.message.slice(-1024).replace(/^[\uDC00-\uDFFF]/, ""),
        messageLength: detail.message.length,
      }
    : detail;
}

export const getErrorMessage = (error: unknown) =>
  error instanceof Error
    ? error.name === "TimeoutError"
      ? "The server took too long to respond. Check the connection."
      : error.message
    : "Unexpected request error."

export class RequestError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = "RequestError"
    this.status = status
  }
}

// The deadline and caller cancellation cover the body, including stalled downloads.
// A response reader keeps JSON, binary and status-only callers on the same path.
export const fetchWithTimeout = async <T>(
  input: RequestInfo | URL,
  read: (response: Response) => Promise<T> | T,
  init: RequestInit = {},
  timeoutMs = 10_000,
): Promise<T> => {
  const caller = init.signal ?? (input instanceof Request ? input.signal : undefined)
  caller?.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort(caller?.reason)
  caller?.addEventListener("abort", cancel, { once: true })
  const timeoutId = setTimeout(() => {
    controller.abort(
      new RequestError("Notes took too long to respond. Check the connection and retry.", 408),
    )
  }, timeoutMs)

  try {
    const response = await fetch(input, { ...init, signal: controller.signal })
    controller.signal.throwIfAborted()
    const result = await read(response)
    controller.signal.throwIfAborted()
    return result
  } catch (error) {
    // A body reader may translate an abort into a generic response error.
    controller.signal.throwIfAborted()
    throw error
  } finally {
    clearTimeout(timeoutId)
    caller?.removeEventListener("abort", cancel)
  }
}

export const readJson = async <T>(response: Response) => {
  const payload = (await response.json().catch(() => null)) as (T & { error?: string }) | null

  if (!response.ok) {
    throw new RequestError(payload?.error ?? "Request failed.", response.status)
  }

  if (!payload) {
    throw new Error("Request returned no response body.")
  }

  return payload as T
}

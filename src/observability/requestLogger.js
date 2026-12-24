export function createStructuredRequestLogger({ loggingEnabled = true } = {}) {
  function emitCompletionRecord({
    httpMethod,
    pathnameText,
    httpStatusNumeric,
    elapsedMilliseconds,
    traceIdentifier,
    actorIdentifier = null,
  }) {
    if (!loggingEnabled) {
      return;
    }
    const structuredEntry = {
      level: httpStatusNumeric >= 500 ? 'error' : httpStatusNumeric >= 400 ? 'warn' : 'info',
      kind: 'http_request',
      method: httpMethod,
      path: pathnameText,
      status_code: httpStatusNumeric,
      latency_ms: Math.round(elapsedMilliseconds * 10) / 10,
      request_id: traceIdentifier,
      ...(actorIdentifier ? { actor_id: actorIdentifier } : {}),
      at: new Date().toISOString(),
    };
    process.stdout.write(`${JSON.stringify(structuredEntry)}\n`);
  }

  return {
    emitCompletionRecord,
  };
}

export class DispatchDomainFault extends Error {
  constructor(httpStatusNumeric, faultCodeTag, humanExplanation, diagnosticDetails = {}) {
    super(humanExplanation);
    this.name = 'DispatchDomainFault';
    this.httpStatusNumeric = httpStatusNumeric;
    this.faultCodeTag = faultCodeTag;
    this.diagnosticDetails = diagnosticDetails;
  }
}

export function craftValidationFault(humanExplanation, flawDetails = {}) {
  return new DispatchDomainFault(400, 'VALIDATION_FAILED', humanExplanation, flawDetails);
}

export function craftUnauthorizedFault(faultCodeTag, humanExplanation, diagnosticDetails = {}) {
  return new DispatchDomainFault(401, faultCodeTag, humanExplanation, diagnosticDetails);
}

export function craftForbiddenFault(humanExplanation, diagnosticDetails = {}) {
  return new DispatchDomainFault(403, 'FORBIDDEN_ACCESS', humanExplanation, diagnosticDetails);
}

export function craftMissingResourceFault(faultCodeTag, humanExplanation, diagnosticDetails = {}) {
  return new DispatchDomainFault(404, faultCodeTag, humanExplanation, diagnosticDetails);
}

export function craftConflictFault(faultCodeTag, humanExplanation, diagnosticDetails = {}) {
  return new DispatchDomainFault(409, faultCodeTag, humanExplanation, diagnosticDetails);
}

export function craftUnprocessableFault(faultCodeTag, humanExplanation, diagnosticDetails = {}) {
  return new DispatchDomainFault(422, faultCodeTag, humanExplanation, diagnosticDetails);
}

export function craftRateLimitFault(retryAfterSeconds) {
  return new DispatchDomainFault(
    429,
    'RATE_LIMIT_EXCEEDED',
    'Too many requests in the current window. Please retry shortly.',
    { retry_after_seconds: retryAfterSeconds }
  );
}

export function formatErrorEnvelope(caughtFailure, traceIdentifier) {
  if (caughtFailure instanceof DispatchDomainFault) {
    return {
      httpStatusNumeric: caughtFailure.httpStatusNumeric,
      envelopeBody: {
        error: {
          code: caughtFailure.faultCodeTag,
          message: caughtFailure.message,
          details: caughtFailure.diagnosticDetails,
          request_id: traceIdentifier,
        },
      },
    };
  }

  return {
    httpStatusNumeric: 500,
    envelopeBody: {
      error: {
        code: 'INTERNAL_SERVER_FAULT',
        message: 'An unexpected internal error occurred.',
        details: {},
        request_id: traceIdentifier,
      },
    },
  };
}

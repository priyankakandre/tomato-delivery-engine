import { craftValidationFault } from './domainFaults.js';

export function assertPlainObject(candidateValue, fieldCaption = 'request body') {
  if (!candidateValue || typeof candidateValue !== 'object' || Array.isArray(candidateValue)) {
    throw craftValidationFault(`${fieldCaption} must be a JSON object.`);
  }
  return candidateValue;
}

export function assertNonBlankText(candidateValue, fieldCaption, maxLengthChars = 512) {
  if (typeof candidateValue !== 'string' || candidateValue.trim().length === 0) {
    throw craftValidationFault(`${fieldCaption} must be a non-empty string.`);
  }
  const cleanedText = candidateValue.trim();
  if (cleanedText.length > maxLengthChars) {
    throw craftValidationFault(`${fieldCaption} exceeds maximum length of ${maxLengthChars} characters.`);
  }
  return cleanedText;
}

export function assertFiniteCoordinatePair(latitudeCandidate, longitudeCandidate, fieldCaption = 'coordinates') {
  const numericLat = Number(latitudeCandidate);
  const numericLng = Number(longitudeCandidate);
  if (!Number.isFinite(numericLat) || numericLat < -90 || numericLat > 90) {
    throw craftValidationFault(`${fieldCaption}.lat must be a number between -90 and 90.`);
  }
  if (!Number.isFinite(numericLng) || numericLng < -180 || numericLng > 180) {
    throw craftValidationFault(`${fieldCaption}.lng must be a number between -180 and 180.`);
  }
  return { lat: numericLat, lng: numericLng };
}

export function assertPositiveInteger(candidateValue, fieldCaption, ceilingValue = 10000) {
  const numericWhole = Number(candidateValue);
  if (!Number.isInteger(numericWhole) || numericWhole < 1 || numericWhole > ceilingValue) {
    throw craftValidationFault(`${fieldCaption} must be an integer between 1 and ${ceilingValue}.`);
  }
  return numericWhole;
}

export function assertNonNegativeInteger(candidateValue, fieldCaption, ceilingValue = 10000) {
  const numericWhole = Number(candidateValue);
  if (!Number.isInteger(numericWhole) || numericWhole < 0 || numericWhole > ceilingValue) {
    throw craftValidationFault(`${fieldCaption} must be an integer between 0 and ${ceilingValue}.`);
  }
  return numericWhole;
}

export function assertPositiveMoneyAmount(candidateValue, fieldCaption) {
  const numericAmount = Number(candidateValue);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw craftValidationFault(`${fieldCaption} must be a positive number.`);
  }
  return Math.round(numericAmount * 100) / 100;
}

export function assertMemberOfEnumeration(candidateValue, allowedChoices, fieldCaption) {
  if (typeof candidateValue !== 'string' || !allowedChoices.includes(candidateValue)) {
    throw craftValidationFault(`${fieldCaption} must be one of: ${allowedChoices.join(', ')}.`, {
      allowed: allowedChoices,
      received: candidateValue,
    });
  }
  return candidateValue;
}

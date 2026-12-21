const EARTH_MEAN_RADIUS_KM = 6371.0088;
const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

export function degreesToRadians(angleDegrees) {
  return (angleDegrees * Math.PI) / 180;
}

export function computeHaversineKilometers(originLat, originLng, destinationLat, destinationLng) {
  const latDeltaRadians = degreesToRadians(destinationLat - originLat);
  const lngDeltaRadians = degreesToRadians(destinationLng - originLng);
  const originLatRadians = degreesToRadians(originLat);
  const destinationLatRadians = degreesToRadians(destinationLat);

  const chordComponent =
    Math.sin(latDeltaRadians / 2) ** 2 +
    Math.cos(originLatRadians) * Math.cos(destinationLatRadians) * Math.sin(lngDeltaRadians / 2) ** 2;

  const centralAngle = 2 * Math.atan2(Math.sqrt(chordComponent), Math.sqrt(Math.max(0, 1 - chordComponent)));
  return EARTH_MEAN_RADIUS_KM * centralAngle;
}

export function computeBearingDegrees(originLat, originLng, destinationLat, destinationLng) {
  const startLatRad = degreesToRadians(originLat);
  const finishLatRad = degreesToRadians(destinationLat);
  const lngSpanRad = degreesToRadians(destinationLng - originLng);

  const verticalProjection = Math.sin(lngSpanRad) * Math.cos(finishLatRad);
  const horizontalProjection =
    Math.cos(startLatRad) * Math.sin(finishLatRad) -
    Math.sin(startLatRad) * Math.cos(finishLatRad) * Math.cos(lngSpanRad);

  const rawBearing = (Math.atan2(verticalProjection, horizontalProjection) * 180) / Math.PI;
  return (rawBearing + 360) % 360;
}

export function computeBearingDifferenceDegrees(alphaBearing, betaBearing) {
  const absoluteGap = Math.abs(alphaBearing - betaBearing) % 360;
  return absoluteGap > 180 ? 360 - absoluteGap : absoluteGap;
}

export function estimateTravelMinutes(distanceKilometers, travelSpeedKmh, prepBufferMinutes = 0) {
  const effectiveSpeed = Math.max(8, Math.min(80, Number.isFinite(travelSpeedKmh) ? travelSpeedKmh : 24));
  const roadDistanceFactor = 1.25;
  const transitMinutes = ((distanceKilometers * roadDistanceFactor) / effectiveSpeed) * 60;
  return Math.max(1, Math.round((transitMinutes + prepBufferMinutes) * 10) / 10);
}

export function encodeGeohashCell(latitudeDegrees, longitudeDegrees, precisionDigits = 6) {
  let latFloor = -90.0;
  let latCeiling = 90.0;
  let lngFloor = -180.0;
  let lngCeiling = 180.0;
  let examineLongitude = true;
  let bitAccumulator = 0;
  let currentBitValue = 0;
  let geohashString = '';

  while (geohashString.length < precisionDigits) {
    if (examineLongitude) {
      const lngMidpoint = (lngFloor + lngCeiling) / 2;
      if (longitudeDegrees >= lngMidpoint) {
        currentBitValue = (currentBitValue << 1) | 1;
        lngFloor = lngMidpoint;
      } else {
        currentBitValue <<= 1;
        lngCeiling = lngMidpoint;
      }
    } else {
      const latMidpoint = (latFloor + latCeiling) / 2;
      if (latitudeDegrees >= latMidpoint) {
        currentBitValue = (currentBitValue << 1) | 1;
        latFloor = latMidpoint;
      } else {
        currentBitValue <<= 1;
        latCeiling = latMidpoint;
      }
    }

    examineLongitude = !examineLongitude;
    bitAccumulator += 1;

    if (bitAccumulator === 5) {
      geohashString += GEOHASH_ALPHABET[currentBitValue];
      bitAccumulator = 0;
      currentBitValue = 0;
    }
  }

  return geohashString;
}

export function enumerateCoveringCells(centerLat, centerLng, searchRadiusKm, precisionDigits = 6) {
  const cellSpanLatDeg = precisionDigits === 5 ? 0.044 : 0.0055;
  const cosLatSafety = Math.max(0.15, Math.cos(degreesToRadians(centerLat)));
  const cellSpanLngDeg = precisionDigits === 5 ? 0.044 / cosLatSafety : 0.011 / cosLatSafety;

  const radiusLatDeg = searchRadiusKm / 111.0;
  const radiusLngDeg = searchRadiusKm / (111.32 * cosLatSafety);

  const ringStepsLat = Math.min(25, Math.ceil(radiusLatDeg / cellSpanLatDeg) + 1);
  const ringStepsLng = Math.min(25, Math.ceil(radiusLngDeg / cellSpanLngDeg) + 1);

  const coveredCells = new Set();
  for (let latStepCursor = -ringStepsLat; latStepCursor <= ringStepsLat; latStepCursor += 1) {
    const sampleLat = Math.max(-89.999, Math.min(89.999, centerLat + latStepCursor * cellSpanLatDeg * 0.85));
    for (let lngStepCursor = -ringStepsLng; lngStepCursor <= ringStepsLng; lngStepCursor += 1) {
      let sampleLng = centerLng + lngStepCursor * cellSpanLngDeg * 0.85;
      if (sampleLng > 180) sampleLng -= 360;
      if (sampleLng < -180) sampleLng += 360;
      coveredCells.add(encodeGeohashCell(sampleLat, sampleLng, precisionDigits));
    }
  }

  return Array.from(coveredCells);
}

export function offsetCoordinatesMeters(anchorLat, anchorLng, northMeters, eastMeters) {
  const displacedLat = anchorLat + northMeters / 111320;
  const cosLat = Math.max(0.15, Math.cos(degreesToRadians(anchorLat)));
  const displacedLng = anchorLng + eastMeters / (111320 * cosLat);
  return {
    lat: Math.round(displacedLat * 1e6) / 1e6,
    lng: Math.round(displacedLng * 1e6) / 1e6,
  };
}

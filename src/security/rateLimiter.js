export function createSlidingWindowLimiter({
  limiterEnabled = true,
  windowDurationMs = 60000,
  generalCeiling = 600,
  pingCeiling = 1200,
} = {}) {
  const bucketRegistry = new Map();

  const pruneIntervalHandle = setInterval(() => {
    const pruneCutoffMs = Date.now() - windowDurationMs;
    for (const [bucketKey, hitTimestamps] of bucketRegistry.entries()) {
      while (hitTimestamps.length > 0 && hitTimestamps[0] <= pruneCutoffMs) {
        hitTimestamps.shift();
      }
      if (hitTimestamps.length === 0) {
        bucketRegistry.delete(bucketKey);
      }
    }
  }, Math.max(15000, windowDurationMs));
  pruneIntervalHandle.unref?.();

  function evaluatePermit(clientBucketKey, isLocationBeacon = false) {
    const activeCeiling = isLocationBeacon ? pingCeiling : generalCeiling;
    if (!limiterEnabled) {
      return {
        permitted: true,
        activeCeiling,
        remainingAllowance: activeCeiling,
        resetEpochSeconds: Math.ceil((Date.now() + windowDurationMs) / 1000),
        retryAfterSeconds: 0,
      };
    }

    const currentEpochMs = Date.now();
    const cutoffEpochMs = currentEpochMs - windowDurationMs;
    let hitTimestamps = bucketRegistry.get(clientBucketKey);
    if (!hitTimestamps) {
      hitTimestamps = [];
      bucketRegistry.set(clientBucketKey, hitTimestamps);
    }

    while (hitTimestamps.length > 0 && hitTimestamps[0] <= cutoffEpochMs) {
      hitTimestamps.shift();
    }

    if (hitTimestamps.length >= activeCeiling) {
      const oldestActiveHitMs = hitTimestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldestActiveHitMs + windowDurationMs - currentEpochMs) / 1000));
      return {
        permitted: false,
        activeCeiling,
        remainingAllowance: 0,
        resetEpochSeconds: Math.ceil((oldestActiveHitMs + windowDurationMs) / 1000),
        retryAfterSeconds,
      };
    }

    hitTimestamps.push(currentEpochMs);
    return {
      permitted: true,
      activeCeiling,
      remainingAllowance: Math.max(0, activeCeiling - hitTimestamps.length),
      resetEpochSeconds: Math.ceil((hitTimestamps[0] + windowDurationMs) / 1000),
      retryAfterSeconds: 0,
    };
  }

  function shutdownLimiter() {
    clearInterval(pruneIntervalHandle);
    bucketRegistry.clear();
  }

  return {
    evaluatePermit,
    shutdownLimiter,
  };
}

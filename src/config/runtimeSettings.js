import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

function hydrateDotEnvFile(dotEnvPath) {
  if (!existsSync(dotEnvPath)) {
    return;
  }
  const dotEnvContent = readFileSync(dotEnvPath, 'utf8');
  for (const rawLine of dotEnvContent.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) {
      continue;
    }
    const equalsOffset = trimmedLine.indexOf('=');
    if (equalsOffset <= 0) {
      continue;
    }
    const settingTitle = trimmedLine.slice(0, equalsOffset).trim();
    const rawSettingLiteral = trimmedLine.slice(equalsOffset + 1).trim();
    const unquotedLiteral = rawSettingLiteral.replace(/^(['"])(.*)\1$/, '$2');
    if (process.env[settingTitle] === undefined) {
      process.env[settingTitle] = unquotedLiteral;
    }
  }
}

hydrateDotEnvFile(resolve(process.cwd(), '.env'));

function readBooleanSwitch(settingTitle, fallbackSwitch) {
  const rawLiteral = process.env[settingTitle];
  if (rawLiteral === undefined || rawLiteral === '') {
    return fallbackSwitch;
  }
  const normalizedLiteral = rawLiteral.trim().toLowerCase();
  return normalizedLiteral === '1' || normalizedLiteral === 'true' || normalizedLiteral === 'yes';
}

function readIntegerSetting(settingTitle, fallbackMagnitude, floorMagnitude) {
  const rawLiteral = process.env[settingTitle];
  if (rawLiteral === undefined || rawLiteral === '') {
    return fallbackMagnitude;
  }
  const parsedMagnitude = Number.parseInt(rawLiteral, 10);
  if (!Number.isFinite(parsedMagnitude) || parsedMagnitude < floorMagnitude) {
    return fallbackMagnitude;
  }
  return parsedMagnitude;
}

function readDecimalSetting(settingTitle, fallbackMagnitude, floorMagnitude) {
  const rawLiteral = process.env[settingTitle];
  if (rawLiteral === undefined || rawLiteral === '') {
    return fallbackMagnitude;
  }
  const parsedMagnitude = Number.parseFloat(rawLiteral);
  if (!Number.isFinite(parsedMagnitude) || parsedMagnitude < floorMagnitude) {
    return fallbackMagnitude;
  }
  return parsedMagnitude;
}

export function buildRuntimeSettings(overridesBag = {}) {
  const compiledSettings = {
    listenPort: readIntegerSetting('PORT', 3000, 0),
    listenInterface: process.env.HOST || '0.0.0.0',
    deploymentMode: process.env.NODE_ENV || 'development',
    jwtSigningKey: process.env.JWT_SIGNING_KEY || 'tomato-local-dev-signing-key-change-me',
    jwtTtlSeconds: readIntegerSetting('JWT_TTL_SECONDS', 86400, 60),
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: readIntegerSetting('WEBHOOK_TOLERANCE_SECONDS', 300, 5),
    evalHooksEnabled: readBooleanSwitch('ENABLE_EVAL_HOOKS', false),
    sqliteLedgerPath: process.env.SQLITE_LEDGER_PATH || './data/tomato-dispatch.sqlite',
    redisConnectionUri: (process.env.REDIS_URL || '').trim(),
    offerLifetimeSeconds: readIntegerSetting('OFFER_TTL_SECONDS', 30, 1),
    riderStalenessSeconds: readIntegerSetting('RIDER_STALE_SECONDS', 60, 2),
    dispatchInitialRadiusKm: readDecimalSetting('DISPATCH_INITIAL_RADIUS_KM', 5, 0.2),
    dispatchExpandedRadiusKm: readDecimalSetting('DISPATCH_EXPANDED_RADIUS_KM', 15, 0.5),
    dispatchSweepIntervalMs: readIntegerSetting('DISPATCH_SWEEP_INTERVAL_MS', 1000, 100),
    dispatchRetryBackoffMs: readIntegerSetting('DISPATCH_RETRY_BACKOFF_MS', 1500, 100),
    batchingEnabled: readBooleanSwitch('BATCHING_ENABLED', true),
    batchMaxPickupKm: readDecimalSetting('BATCH_MAX_PICKUP_KM', 1.5, 0.1),
    batchMaxDetourKm: readDecimalSetting('BATCH_MAX_DETOUR_KM', 2.0, 0.1),
    defaultCourierSpeedKmh: readDecimalSetting('DEFAULT_RIDER_SPEED_KMH', 24, 5),
    rateLimitEnabled: readBooleanSwitch('RATE_LIMIT_ENABLED', true),
    rateLimitGeneralPerMin: readIntegerSetting('RATE_LIMIT_GENERAL_PER_MIN', 3000, 10),
    rateLimitPingPerMin: readIntegerSetting('RATE_LIMIT_PING_PER_MIN', 5000, 20),
    requestLogsEnabled: readBooleanSwitch('REQUEST_LOGS_ENABLED', process.env.NODE_ENV !== 'test'),
    geminiApiKey: (process.env.GEMINI_API_KEY || '').trim(),
    geminiModelName: (process.env.GEMINI_MODEL || 'gemini-2.0-flash').trim(),
    openAiApiKey: (process.env.OPENAI_API_KEY || '').trim(),
    openAiModelName: (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim(),
    customerCancelWindowSeconds: readIntegerSetting('CUSTOMER_CANCEL_WINDOW_SECONDS', 180, 0),
    locationFlushIntervalMs: readIntegerSetting('LOCATION_FLUSH_INTERVAL_MS', 1500, 100),
    sseHeartbeatIntervalMs: readIntegerSetting('SSE_HEARTBEAT_INTERVAL_MS', 15000, 1000),
  };

  return Object.freeze({ ...compiledSettings, ...overridesBag });
}

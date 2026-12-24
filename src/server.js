import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { buildRuntimeSettings } from './config/runtimeSettings.js';
import {
  craftMissingResourceFault,
  craftRateLimitFault,
  formatErrorEnvelope,
} from './kernel/domainFaults.js';
import { mintTraceIdentifier } from './kernel/uniqueTokens.js';
import { openLedgerDatabase } from './persistence/ledgerDatabase.js';
import { createJwtAuthority } from './security/jwtAuthority.js';
import { createSlidingWindowLimiter } from './security/rateLimiter.js';
import { createStructuredRequestLogger } from './observability/requestLogger.js';
import { createGeohashSpatialStore } from './locations/geohashSpatialStore.js';
import { createRedisGeoAdapter } from './locations/redisGeoAdapter.js';
import { createBatchingAdvisor } from './dispatch/batchingAdvisor.js';
import { createSurgeBalancer } from './dispatch/surgeBalancer.js';
import { createOfferCoordinator } from './dispatch/offerCoordinator.js';
import { createAsyncDispatchWorker } from './dispatch/asyncDispatchWorker.js';
import { createParcelService } from './orders/parcelService.js';
import { createSettlementService } from './payments/settlementService.js';
import { createTrackingHub } from './realtime/trackingHub.js';
import { createSupportToolbox } from './support/supportToolbox.js';
import { createAiSupportAgent } from './support/aiSupportAgent.js';
import { createActorProvisioner } from './eval/actorProvisioner.js';
import { createRouteRegistry } from './http/routeRegistry.js';
import { registerApiRoutes } from './http/apiControllers.js';
import {
  extractBearerCredential,
  resolveCallerIpAddress,
  writeJsonReply,
} from './http/httpEnvelope.js';

export function buildTomatoDispatchApp(settingsOverrides = {}) {
  const settings = buildRuntimeSettings(settingsOverrides);
  const ledger = openLedgerDatabase(settings.sqliteLedgerPath);
  const jwtAuthority = createJwtAuthority(settings.jwtSigningKey, settings.jwtTtlSeconds);
  const rateLimiter = createSlidingWindowLimiter({
    limiterEnabled: settings.rateLimitEnabled,
    generalCeiling: settings.rateLimitGeneralPerMin,
    pingCeiling: settings.rateLimitPingPerMin,
  });
  const requestLogger = createStructuredRequestLogger({
    loggingEnabled: settings.requestLogsEnabled,
  });

  const redisAdapter = createRedisGeoAdapter(settings.redisConnectionUri);

  let dispatchWorkerReference = null;

  const spatialStore = createGeohashSpatialStore({
    ledger,
    stalenessSeconds: settings.riderStalenessSeconds,
    flushIntervalMs: settings.locationFlushIntervalMs,
    onCourierOffline: (offlineCourierId) => {
      if (redisAdapter) {
        redisAdapter.mirrorOfflineEvictionToRedis([offlineCourierId]);
      }
      if (dispatchWorkerReference) {
        dispatchWorkerReference.nudgeWorker();
      }
    },
  });

  const trackingHub = createTrackingHub({ ledger, settings, spatialStore });

  const batchingAdvisor = createBatchingAdvisor({
    ledger,
    batchingEnabled: settings.batchingEnabled,
    maxPickupSeparationKm: settings.batchMaxPickupKm,
    maxRouteDetourKm: settings.batchMaxDetourKm,
  });

  const surgeBalancer = createSurgeBalancer({
    ledger,
    spatialStore,
    initialRadiusKm: settings.dispatchInitialRadiusKm,
    expandedRadiusKm: settings.dispatchExpandedRadiusKm,
  });

  const offerCoordinator = createOfferCoordinator({
    ledger,
    settings,
    spatialStore,
    batchingAdvisor,
    trackingHub,
    onOrderNeedsRedispatch: (parcelIdentifier) => {
      if (dispatchWorkerReference) {
        dispatchWorkerReference.enqueueRedispatch(parcelIdentifier);
      }
    },
  });

  const dispatchWorker = createAsyncDispatchWorker({
    ledger,
    settings,
    spatialStore,
    offerCoordinator,
    batchingAdvisor,
    surgeBalancer,
  });
  dispatchWorkerReference = dispatchWorker;

  const parcelService = createParcelService({
    ledger,
    settings,
    surgeBalancer,
    spatialStore,
    trackingHub,
    onDispatchEnqueued: () => dispatchWorker.nudgeWorker(),
  });

  const settlementService = createSettlementService({
    ledger,
    settings,
    trackingHub,
  });

  const supportToolbox = createSupportToolbox({
    ledger,
    settings,
    spatialStore,
    surgeBalancer,
  });

  const aiSupportAgent = createAiSupportAgent({
    settings,
    toolbox: supportToolbox,
    parcelService,
  });

  const actorProvisioner = createActorProvisioner({
    ledger,
    settings,
    jwtAuthority,
    spatialStore,
  });

  const routeRegistry = createRouteRegistry();
  registerApiRoutes({
    routeRegistry,
    ledger,
    settings,
    jwtAuthority,
    spatialStore,
    redisAdapter,
    parcelService,
    settlementService,
    offerCoordinator,
    dispatchWorker,
    trackingHub,
    surgeBalancer,
    supportToolbox,
    aiSupportAgent,
    actorProvisioner,
  });

  const httpListener = createServer(async (incomingEnvelope, outboundReply) => {
    const traceIdentifier = mintTraceIdentifier();
    const requestStartedHrtime = process.hrtime.bigint();
    let loggedActorIdentifier = null;
    let loggedPathnameText = '/';
    outboundReply.setHeader('X-Request-Id', traceIdentifier);

    outboundReply.once('finish', () => {
      const elapsedNanoseconds = Number(process.hrtime.bigint() - requestStartedHrtime);
      requestLogger.emitCompletionRecord({
        httpMethod: incomingEnvelope.method || 'GET',
        pathnameText: loggedPathnameText,
        httpStatusNumeric: outboundReply.statusCode,
        elapsedMilliseconds: elapsedNanoseconds / 1e6,
        traceIdentifier,
        actorIdentifier: loggedActorIdentifier,
      });
    });

    if (incomingEnvelope.method === 'OPTIONS') {
      outboundReply.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Signature',
      });
      outboundReply.end();
      return;
    }

    try {
      const parsedRequestAddress = new URL(
        incomingEnvelope.url || '/',
        `http://${incomingEnvelope.headers.host || 'localhost'}`
      );
      const pathnameText = parsedRequestAddress.pathname;
      loggedPathnameText = pathnameText;
      const isLocationPingPath = /^\/api\/riders\/[^/]+\/location\/?$/.test(pathnameText);
      const isExemptFromLimit =
        pathnameText === '/health' ||
        pathnameText === '/api/payments/webhook' ||
        pathnameText === '/api/eval/actors';

      if (!isExemptFromLimit) {
        const bearerSnippet = extractBearerCredential(incomingEnvelope, parsedRequestAddress.searchParams);
        let rateBucketSubject = resolveCallerIpAddress(incomingEnvelope);
        if (bearerSnippet) {
          try {
            const verifiedCaller = jwtAuthority.verifyAccessCredential(bearerSnippet);
            rateBucketSubject = verifiedCaller.actorIdentifier;
            loggedActorIdentifier = verifiedCaller.actorIdentifier;
          } catch {
            // Keep IP bucket when token is invalid or missing
          }
        }
        const clientIdentityKey = `${rateBucketSubject}:${isLocationPingPath ? 'ping' : 'std'}`;
        const permitOutcome = rateLimiter.evaluatePermit(clientIdentityKey, isLocationPingPath);
        outboundReply.setHeader('X-RateLimit-Limit', String(permitOutcome.activeCeiling));
        outboundReply.setHeader('X-RateLimit-Remaining', String(permitOutcome.remainingAllowance));
        outboundReply.setHeader('X-RateLimit-Reset', String(permitOutcome.resetEpochSeconds));
        if (!permitOutcome.permitted) {
          throw craftRateLimitFault(permitOutcome.retryAfterSeconds);
        }
      }

      const matchedRoute = routeRegistry.resolveRoute(incomingEnvelope.method || 'GET', pathnameText);
      if (!matchedRoute) {
        throw craftMissingResourceFault(
          'ROUTE_NOT_FOUND',
          `No endpoint found for ${incomingEnvelope.method} ${pathnameText}.`
        );
      }

      await matchedRoute.routeCallback({
        incomingEnvelope,
        outboundReply,
        routeSegments: matchedRoute.routeSegments,
        parsedSearchParams: parsedRequestAddress.searchParams,
        traceIdentifier,
      });
    } catch (caughtFailure) {
      if (outboundReply.headersSent) {
        outboundReply.end();
        return;
      }
      const { httpStatusNumeric, envelopeBody } = formatErrorEnvelope(caughtFailure, traceIdentifier);
      writeJsonReply(outboundReply, httpStatusNumeric, envelopeBody);
    }
  });

  // WebSocket upgrade handler at /ws/orders/:id/track?token=<jwt>
  httpListener.on('upgrade', (incomingUpgrade, rawSocket) => {
    try {
      const parsedUpgradeAddress = new URL(
        incomingUpgrade.url || '/',
        `http://${incomingUpgrade.headers.host || 'localhost'}`
      );
      const wsRouteMatch = /^\/ws\/orders\/([^/]+)\/track\/?$/.exec(parsedUpgradeAddress.pathname);
      if (!wsRouteMatch) {
        rawSocket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        rawSocket.destroy();
        return;
      }

      const parcelIdentifier = decodeURIComponent(wsRouteMatch[1]);
      const bearerCredential = extractBearerCredential(incomingUpgrade, parsedUpgradeAddress.searchParams);
      const callerPrincipal = jwtAuthority.verifyAccessCredential(bearerCredential);
      parcelService.fetchParcelById({ parcelIdentifier, callerPrincipal });
      trackingHub.attachWebSocketSubscriber(parcelIdentifier, incomingUpgrade, rawSocket);
    } catch {
      rawSocket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      rawSocket.destroy();
    }
  });

  async function startListening() {
    await new Promise((resolveReady) => {
      httpListener.listen(settings.listenPort, settings.listenInterface, resolveReady);
    });
    const boundAddress = httpListener.address();
    const resolvedPort = typeof boundAddress === 'object' && boundAddress ? boundAddress.port : settings.listenPort;
    return {
      host: settings.listenInterface,
      port: resolvedPort,
      baseUrl: `http://127.0.0.1:${resolvedPort}`,
    };
  }

  async function stopGracefully() {
    dispatchWorker.shutdownWorker();
    trackingHub.shutdownTrackingHub();
    spatialStore.shutdownSpatialStore();
    if (redisAdapter) {
      redisAdapter.shutdownRedisAdapter();
    }
    rateLimiter.shutdownLimiter();
    await new Promise((resolveClosed) => httpListener.close(() => resolveClosed()));
    ledger.closeLedger();
  }

  return {
    httpListener,
    settings,
    ledger,
    spatialStore,
    dispatchWorker,
    offerCoordinator,
    startListening,
    stopGracefully,
  };
}

const isExecutedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isExecutedDirectly) {
  const tomatoApp = buildTomatoDispatchApp();
  tomatoApp.startListening().then(({ port }) => {
    console.log(
      `Tomato Dispatch Backend listening on http://localhost:${port} (docs: /docs, evalHooks: ${tomatoApp.settings.evalHooksEnabled})`
    );
  });

  const handleTerminationSignal = () => {
    tomatoApp.stopGracefully().then(() => process.exit(0));
  };
  process.on('SIGINT', handleTerminationSignal);
  process.on('SIGTERM', handleTerminationSignal);
}

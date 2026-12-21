export function createRouteRegistry() {
  const registeredRoutes = [];

  function mountRoute(httpVerb, pathPattern, routeCallback) {
    const normalizedVerb = httpVerb.toUpperCase();
    const patternSegments = pathPattern.split('/').filter(Boolean);
    const dynamicParamNames = [];

    const regexPieces = patternSegments.map((segmentToken) => {
      if (segmentToken.startsWith(':')) {
        dynamicParamNames.push(segmentToken.slice(1));
        return '([^/]+)';
      }
      return segmentToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    });

    const compiledMatcher = new RegExp(`^/${regexPieces.join('/')}/?$`);
    registeredRoutes.push({
      httpVerb: normalizedVerb,
      compiledMatcher,
      dynamicParamNames,
      routeCallback,
    });
  }

  function resolveRoute(httpVerb, pathnameText) {
    const normalizedVerb = httpVerb.toUpperCase();
    for (const candidateRoute of registeredRoutes) {
      if (candidateRoute.httpVerb !== normalizedVerb) {
        continue;
      }
      const captureOutcome = candidateRoute.compiledMatcher.exec(pathnameText);
      if (!captureOutcome) {
        continue;
      }
      const extractedSegments = {};
      candidateRoute.dynamicParamNames.forEach((paramTitle, captureOffset) => {
        extractedSegments[paramTitle] = decodeURIComponent(captureOutcome[captureOffset + 1]);
      });
      return {
        routeCallback: candidateRoute.routeCallback,
        routeSegments: extractedSegments,
      };
    }
    return null;
  }

  return {
    mountRoute,
    resolveRoute,
  };
}

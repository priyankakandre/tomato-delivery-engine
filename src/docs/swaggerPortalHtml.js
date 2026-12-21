export function renderSwaggerPortalHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Dispatch API Docs</title>
  <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #fafafa; color: #1f2937; }
    .offline-banner { max-width: 960px; margin: 24px auto; padding: 20px; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 10px; }
    .endpoint-row { padding: 10px 12px; border-bottom: 1px solid #f3f4f6; display: flex; gap: 12px; align-items: baseline; }
    .verb-pill { font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 4px; background: #ef4444; color: #fff; text-transform: uppercase; min-width: 56px; text-align: center; }
    .verb-get { background: #2563eb; }
    .path-text { font-family: ui-monospace, SFMono-Regular, monospace; font-weight: 600; }
  </style>
</head>
<body>
  <div id="swagger-ui"></div>
  <div id="fallback-docs" class="offline-banner" style="display:none;">
    <h1>Tomato Dispatch API</h1>
    <p>OpenAPI 3.1 JSON available at <a href="/openapi.json">/openapi.json</a>.</p>
    <div id="fallback-list"></div>
  </div>
  <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
  <script>
    if (window.SwaggerUIBundle) {
      window.SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger-ui', deepLinking: true });
    } else {
      document.getElementById('fallback-docs').style.display = 'block';
      fetch('/openapi.json').then(function (reply) { return reply.json(); }).then(function (specDoc) {
        var holder = document.getElementById('fallback-list');
        Object.keys(specDoc.paths).forEach(function (routePath) {
          var verbMap = specDoc.paths[routePath];
          Object.keys(verbMap).forEach(function (httpVerb) {
            var rowNode = document.createElement('div');
            rowNode.className = 'endpoint-row';
            var pillNode = document.createElement('span');
            pillNode.className = 'verb-pill ' + (httpVerb === 'get' ? 'verb-get' : '');
            pillNode.textContent = httpVerb;
            var pathNode = document.createElement('span');
            pathNode.className = 'path-text';
            pathNode.textContent = routePath;
            var summaryNode = document.createElement('span');
            summaryNode.textContent = verbMap[httpVerb].summary || '';
            rowNode.appendChild(pillNode);
            rowNode.appendChild(pathNode);
            rowNode.appendChild(summaryNode);
            holder.appendChild(rowNode);
          });
        });
      });
    }
  </script>
</body>
</html>`;
}

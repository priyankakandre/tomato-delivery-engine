export function renderLiveDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Tomato Dispatch Live Dashboard</title>
  <style>
    :root {
      --bg-canvas: #0f1115;
      --bg-panel: #171a21;
      --border-soft: #262b36;
      --ink-main: #eef2f7;
      --ink-muted: #9aa4b2;
      --tomato-accent: #ff4d4f;
      --emerald-ok: #22c55e;
      --amber-wait: #f59e0b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg-canvas);
      color: var(--ink-main);
    }
    .shell { max-width: 1080px; margin: 0 auto; display: grid; gap: 16px; }
    header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    .brand { display: flex; align-items: center; gap: 10px; }
    .badge {
      background: rgba(255, 77, 79, 0.16);
      color: var(--tomato-accent);
      border: 1px solid rgba(255, 77, 79, 0.4);
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .links a { color: var(--ink-muted); text-decoration: none; margin-left: 14px; font-size: 14px; }
    .links a:hover { color: var(--ink-main); }
    .grid-top { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; }
    .panel {
      background: var(--bg-panel);
      border: 1px solid var(--border-soft);
      border-radius: 12px;
      padding: 16px;
    }
    .metric-label { font-size: 12px; color: var(--ink-muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .metric-value { font-size: 26px; font-weight: 700; margin-top: 6px; }
    .controls { display: grid; grid-template-columns: 1fr 1fr auto auto; gap: 10px; align-items: center; }
    @media (max-width: 780px) { .controls { grid-template-columns: 1fr; } }
    input {
      background: #0d1016;
      border: 1px solid var(--border-soft);
      color: var(--ink-main);
      padding: 10px 12px;
      border-radius: 8px;
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 13px;
    }
    button {
      padding: 10px 14px;
      border-radius: 8px;
      border: none;
      cursor: pointer;
      font-weight: 600;
      font-size: 13px;
      background: var(--tomato-accent);
      color: #fff;
    }
    button.secondary { background: #262b36; color: var(--ink-main); }
    .event-log {
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 12px;
      max-height: 290px;
      overflow-y: auto;
      background: #0d1016;
      border: 1px solid var(--border-soft);
      border-radius: 8px;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .log-row { border-left: 3px solid var(--tomato-accent); padding-left: 8px; color: #dbe4ef; word-break: break-word; }
    .log-row.ok { border-color: var(--emerald-ok); }
    .log-row.warn { border-color: var(--amber-wait); }
    .split { display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 16px; }
    @media (max-width: 840px) { .split { grid-template-columns: 1fr; } }
    .status-pill { font-weight: 700; color: var(--emerald-ok); }
    .muted { color: var(--ink-muted); font-size: 13px; }
  </style>
</head>
<body>
  <div class="shell">
    <header>
      <div class="brand">
        <h1 style="margin:0;font-size:22px;">Tomato Dispatch Live Console</h1>
        <span class="badge">SSE Realtime</span>
      </div>
      <nav class="links">
        <a href="/docs">Swagger /docs</a>
        <a href="/openapi.json">OpenAPI JSON</a>
        <a href="/health">Health JSON</a>
      </nav>
    </header>

    <section class="grid-top">
      <div class="panel"><div class="metric-label">Service Health</div><div class="metric-value" id="metric-health">Checking...</div></div>
      <div class="panel"><div class="metric-label">Online Riders</div><div class="metric-value" id="metric-online">0</div></div>
      <div class="panel"><div class="metric-label">Queue (Queued / Done)</div><div class="metric-value" id="metric-queue">0 / 0</div></div>
      <div class="panel"><div class="metric-label">Live Trackers (SSE / WS)</div><div class="metric-value" id="metric-trackers">0 / 0</div></div>
    </section>

    <section class="panel">
      <div class="metric-label" style="margin-bottom:10px;">Subscribe to an Order (GET /api/orders/:id/track)</div>
      <div class="controls">
        <input id="input-order" type="text" placeholder="Order ID (e.g. ord_...)" />
        <input id="input-token" type="text" placeholder="JWT Bearer token (customer/admin/rider)" />
        <button id="btn-connect" type="button">Track Live</button>
        <button id="btn-support" class="secondary" type="button">Ask AI Support</button>
      </div>
      <p class="muted" id="stream-banner" style="margin:10px 0 0 0;">Disconnected. Paste an order ID and JWT to stream live rider coordinates and ETA updates.</p>
    </section>

    <section class="split">
      <div class="panel">
        <div class="metric-label" style="margin-bottom:8px;">Live Tracking Event Feed</div>
        <div class="event-log" id="event-feed"></div>
      </div>
      <div class="panel">
        <div class="metric-label" style="margin-bottom:8px;">Tracked Order Snapshot &amp; AI Support</div>
        <div style="display:grid;gap:8px;font-size:14px;">
          <div>Status: <span class="status-pill" id="snap-status">—</span></div>
          <div>Rider: <span id="snap-rider">—</span></div>
          <div>ETA: <span id="snap-eta">—</span></div>
          <div>Coordinates: <span id="snap-coords" style="font-family:monospace;">—</span></div>
          <hr style="border:none;border-top:1px solid var(--border-soft);margin:6px 0;" />
          <div class="metric-label">Grounded Support Answer</div>
          <div id="support-answer" class="muted">Click "Ask AI Support" to invoke read-only order/telemetry/delay tools.</div>
        </div>
      </div>
    </section>
  </div>

  <script>
    var activeEventStream = null;

    function appendFeedLine(labelText, detailPayload, toneClass) {
      var feedNode = document.getElementById('event-feed');
      var rowNode = document.createElement('div');
      rowNode.className = 'log-row ' + (toneClass || '');
      rowNode.textContent = '[' + new Date().toLocaleTimeString() + '] ' + labelText + ' ' + JSON.stringify(detailPayload);
      feedNode.prepend(rowNode);
      while (feedNode.children.length > 40) {
        feedNode.removeChild(feedNode.lastChild);
      }
    }

    function applySnapshotFields(eventPayload) {
      if (eventPayload.status) document.getElementById('snap-status').textContent = eventPayload.status;
      if (eventPayload.rider_id !== undefined) document.getElementById('snap-rider').textContent = eventPayload.rider_id || 'Unassigned';
      if (eventPayload.eta_minutes !== undefined && eventPayload.eta_minutes !== null) {
        document.getElementById('snap-eta').textContent = eventPayload.eta_minutes + ' min';
      }
      var coordSource = eventPayload.rider_location || (eventPayload.lat !== undefined ? eventPayload : null);
      if (coordSource && coordSource.lat !== undefined && coordSource.lng !== undefined) {
        document.getElementById('snap-coords').textContent = coordSource.lat.toFixed(5) + ', ' + coordSource.lng.toFixed(5);
      }
    }

    async function refreshHealthPanel() {
      try {
        var reply = await fetch('/health');
        var metrics = await reply.json();
        document.getElementById('metric-health').textContent = metrics.healthy ? 'Healthy' : 'Degraded';
        document.getElementById('metric-health').style.color = metrics.healthy ? 'var(--emerald-ok)' : 'var(--tomato-accent)';
        document.getElementById('metric-online').textContent = String(metrics.spatial.onlineCouriers);
        document.getElementById('metric-queue').textContent = metrics.queue.QUEUED + ' / ' + metrics.queue.DONE;
        document.getElementById('metric-trackers').textContent =
          metrics.realtime.activeSseSubscribers + ' / ' + metrics.realtime.activeWebSocketSubscribers;
      } catch {
        document.getElementById('metric-health').textContent = 'Offline';
        document.getElementById('metric-health').style.color = 'var(--tomato-accent)';
      }
    }

    document.getElementById('btn-connect').addEventListener('click', function () {
      var orderIdInput = document.getElementById('input-order').value.trim();
      var jwtInput = document.getElementById('input-token').value.trim();
      if (!orderIdInput || !jwtInput) {
        document.getElementById('stream-banner').textContent = 'Please enter both Order ID and JWT token.';
        return;
      }
      if (activeEventStream) {
        activeEventStream.close();
      }
      var streamUrl = '/api/orders/' + encodeURIComponent(orderIdInput) + '/track?token=' + encodeURIComponent(jwtInput);
      activeEventStream = new EventSource(streamUrl);
      document.getElementById('stream-banner').textContent = 'Connected to ' + orderIdInput + ' (listening for live events).';

      ['snapshot', 'location', 'status', 'assignment', 'payment', 'offer_dispatched'].forEach(function (topicLabel) {
        activeEventStream.addEventListener(topicLabel, function (streamEvent) {
          var parsedFrame = JSON.parse(streamEvent.data);
          applySnapshotFields(parsedFrame);
          appendFeedLine(topicLabel.toUpperCase(), parsedFrame, topicLabel === 'location' || topicLabel === 'assignment' ? 'ok' : '');
        });
      });

      activeEventStream.addEventListener('error', function () {
        document.getElementById('stream-banner').textContent = 'Stream error or disconnected (check order ID and token).';
      });
    });

    document.getElementById('btn-support').addEventListener('click', async function () {
      var orderIdInput = document.getElementById('input-order').value.trim();
      var jwtInput = document.getElementById('input-token').value.trim();
      if (!orderIdInput || !jwtInput) {
        document.getElementById('support-answer').textContent = 'Enter both Order ID and JWT token first.';
        return;
      }
      try {
        var supportReply = await fetch('/api/support/ask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + jwtInput },
          body: JSON.stringify({ order_id: orderIdInput, question: 'Where is my order and why is it late?' }),
        });
        var supportBody = await supportReply.json();
        document.getElementById('support-answer').textContent =
          supportReply.ok
            ? supportBody.answer + ' [delay_reason: ' + supportBody.delay_reason + ']'
            : (supportBody.error ? supportBody.error.message : 'Support request failed.');
        appendFeedLine('SUPPORT', supportBody, supportReply.ok ? 'ok' : 'warn');
      } catch {
        document.getElementById('support-answer').textContent = 'Failed to reach /api/support/ask.';
      }
    });

    refreshHealthPanel();
    setInterval(refreshHealthPanel, 3000);
  </script>
</body>
</html>`;
}

import { craftForbiddenFault, craftMissingResourceFault } from '../kernel/domainFaults.js';
import { assertNonBlankText, assertPlainObject } from '../kernel/jsonValidator.js';

export function createAiSupportAgent({ settings, toolbox, parcelService }) {
  function synthesizeGroundedReply({
    questionText,
    orderSnapshot,
    riderTelemetry,
    dispatchDiagnostics,
    delayClassification,
  }) {
    const normalizedQuestion = questionText.toLowerCase();
    const isAskingDelay =
      normalizedQuestion.includes('late') ||
      normalizedQuestion.includes('delay') ||
      normalizedQuestion.includes('slow') ||
      normalizedQuestion.includes('why') ||
      normalizedQuestion.includes('wait');

    const statusPhrase = `Your order (${orderSnapshot.order_id}) is currently in status ${orderSnapshot.status}`;
    let locationDetail = '';

    if (orderSnapshot.status === 'PLACED') {
      locationDetail =
        orderSnapshot.payment_status === 'SUCCEEDED'
          ? 'Payment has succeeded and the restaurant will accept it shortly.'
          : `Payment status is ${orderSnapshot.payment_status}; the restaurant can accept it once payment succeeds.`;
    } else if (orderSnapshot.status === 'ACCEPTED') {
      locationDetail = 'The restaurant is currently preparing your food. No rider is assigned yet.';
    } else if (orderSnapshot.status === 'READY') {
      if (riderTelemetry.assigned) {
        locationDetail = riderTelemetry.online
          ? `Rider ${riderTelemetry.rider_id} is assigned (${riderTelemetry.distance_to_pickup_km} km from the restaurant, ETA ${riderTelemetry.eta_minutes} minutes).`
          : `Rider ${riderTelemetry.rider_id} is assigned, but their last location ping is stale (currently offline).`;
      } else {
        locationDetail = `We are actively dispatching a rider (${dispatchDiagnostics.nearby_online_riders} online riders nearby; ${dispatchDiagnostics.total_offers_sent} offer(s) sent so far).`;
      }
    } else if (orderSnapshot.status === 'PICKED_UP') {
      locationDetail = riderTelemetry.online
        ? `Rider ${riderTelemetry.rider_id} has picked up your order and is ${riderTelemetry.distance_to_dropoff_km} km away with an ETA of ${riderTelemetry.eta_minutes} minutes.`
        : `Rider ${riderTelemetry.rider_id} picked up your order, though live GPS pings are currently stale.`;
    } else if (orderSnapshot.status === 'DELIVERED') {
      locationDetail = `Your order was delivered at ${orderSnapshot.delivered_at}.`;
    } else if (orderSnapshot.status === 'CANCELLED') {
      locationDetail = `Your order was cancelled (${orderSnapshot.cancellation_reason || 'reason unspecified'}).`;
    }

    if (isAskingDelay) {
      return `${statusPhrase}. Delay classification: ${delayClassification.code} — ${delayClassification.summary} ${locationDetail}`;
    }

    if (delayClassification.code !== 'ON_TRACK' && delayClassification.code !== 'ORDER_DELIVERED') {
      return `${statusPhrase}. ${locationDetail} Note: ${delayClassification.summary}`;
    }

    return `${statusPhrase}. ${locationDetail}`;
  }

  async function invokeOptionalLlmGrounded({
    questionText,
    orderSnapshot,
    timelineRecord,
    riderTelemetry,
    dispatchDiagnostics,
    delayClassification,
  }) {
    const groundingPrompt = [
      'You are Tomato customer support.',
      'Answer concisely using ONLY the verified tool outputs below.',
      `Never invent or alter the order status. The exact real status is "${orderSnapshot.status}".`,
      `Verified tool outputs: ${JSON.stringify({
        order_snapshot: orderSnapshot,
        timeline: timelineRecord,
        rider_telemetry: riderTelemetry,
        dispatch_diagnostics: dispatchDiagnostics,
        delay_classification: delayClassification,
      })}`,
      `User question: ${questionText}`,
    ].join('\n\n');

    if (settings.geminiApiKey) {
      try {
        const geminiEndpoint = `https://generativelanguage.googleapis.com/v1beta/models/${settings.geminiModelName}:generateContent?key=${encodeURIComponent(settings.geminiApiKey)}`;
        const geminiResponse = await fetch(geminiEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: groundingPrompt }] }],
            generationConfig: { temperature: 0.1, maxOutputTokens: 250 },
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (geminiResponse.ok) {
          const geminiPayload = await geminiResponse.json();
          const candidateText = geminiPayload?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (candidateText && candidateText.includes(orderSnapshot.status)) {
            return { prose: candidateText, engine: `gemini:${settings.geminiModelName}` };
          }
        }
      } catch {
        // Gracefully fall back to deterministic grounded synthesis
      }
    }

    if (settings.openAiApiKey) {
      try {
        const openAiResponse = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${settings.openAiApiKey}`,
          },
          body: JSON.stringify({
            model: settings.openAiModelName,
            temperature: 0.1,
            max_tokens: 250,
            messages: [
              {
                role: 'system',
                content:
                  'Answer strictly from the provided verified tool outputs. Never invent or guess an order status.',
              },
              { role: 'user', content: groundingPrompt },
            ],
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (openAiResponse.ok) {
          const openAiPayload = await openAiResponse.json();
          const replyText = openAiPayload?.choices?.[0]?.message?.content?.trim();
          if (replyText && replyText.includes(orderSnapshot.status)) {
            return { prose: replyText, engine: `openai:${settings.openAiModelName}` };
          }
        }
      } catch {
        // Gracefully fall back to deterministic grounded synthesis
      }
    }

    return null;
  }

  async function answerOrderSupportQuery({ rawRequestPayload, callerPrincipal }) {
    const verifiedBody = assertPlainObject(rawRequestPayload, 'support request');
    const targetParcelId = assertNonBlankText(verifiedBody.order_id, 'order_id', 80);
    const questionText = assertNonBlankText(
      verifiedBody.question ?? verifiedBody.message,
      'question',
      600
    );

    const existingParcel = parcelService.fetchParcelForSystem(targetParcelId);
    if (!existingParcel) {
      throw craftMissingResourceFault('ORDER_NOT_FOUND', `Order ${targetParcelId} was not found.`);
    }

    const viewerPermitted =
      callerPrincipal.actorRole === 'admin' ||
      callerPrincipal.actorIdentifier === existingParcel.customer_id ||
      callerPrincipal.actorIdentifier === existingParcel.restaurant_id ||
      callerPrincipal.actorIdentifier === existingParcel.assigned_rider_id;
    if (!viewerPermitted) {
      throw craftForbiddenFault('You do not have permission to query support for this order.');
    }

    // Explicit grounded tool-call trace
    const toolTraceLog = [];

    const orderSnapshot = toolbox.fetchOrderSnapshotTool(targetParcelId);
    toolTraceLog.push({ tool: 'fetch_order_snapshot', arguments: { order_id: targetParcelId }, output: orderSnapshot });

    const timelineRecord = toolbox.fetchOrderTimelineTool(targetParcelId);
    toolTraceLog.push({ tool: 'fetch_order_timeline', arguments: { order_id: targetParcelId }, output: timelineRecord });

    const riderTelemetry = toolbox.fetchRiderTelemetryTool(targetParcelId);
    toolTraceLog.push({ tool: 'fetch_rider_telemetry', arguments: { order_id: targetParcelId }, output: riderTelemetry });

    const dispatchDiagnostics = toolbox.fetchDispatchDiagnosticsTool(targetParcelId);
    toolTraceLog.push({
      tool: 'fetch_dispatch_diagnostics',
      arguments: { order_id: targetParcelId },
      output: dispatchDiagnostics,
    });

    const delayClassification = toolbox.classifyDelayReasonTool(targetParcelId);
    toolTraceLog.push({
      tool: 'classify_delay_reason',
      arguments: { order_id: targetParcelId },
      output: delayClassification,
    });

    const llmOutcome = await invokeOptionalLlmGrounded({
      questionText,
      orderSnapshot,
      timelineRecord,
      riderTelemetry,
      dispatchDiagnostics,
      delayClassification,
    });

    const groundedAnswerProse =
      llmOutcome?.prose ||
      synthesizeGroundedReply({
        questionText,
        orderSnapshot,
        riderTelemetry,
        dispatchDiagnostics,
        delayClassification,
      });

    return {
      order_id: targetParcelId,
      order_status: orderSnapshot.status,
      payment_status: orderSnapshot.payment_status,
      eta_minutes: riderTelemetry.eta_minutes ?? orderSnapshot.eta_minutes,
      rider_id: orderSnapshot.assigned_rider_id,
      delay_reason: delayClassification.code,
      delay_classification: delayClassification,
      answer: groundedAnswerProse,
      grounded: true,
      engine: llmOutcome?.engine || 'deterministic-tool-agent',
      tool_calls: toolTraceLog,
    };
  }

  return {
    answerOrderSupportQuery,
  };
}

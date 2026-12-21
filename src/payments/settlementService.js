import {
  craftMissingResourceFault,
  craftUnprocessableFault,
  craftValidationFault,
} from '../kernel/domainFaults.js';
import { assertNonBlankText, assertPlainObject, assertPositiveMoneyAmount } from '../kernel/jsonValidator.js';
import { verifyPaymentWebhookSignature } from '../security/webhookVerifier.js';

export function createSettlementService({ ledger, settings, trackingHub }) {
  const selectReceiptStmt = ledger.connection.prepare(
    'SELECT * FROM payment_webhook_receipts WHERE webhook_event_identifier = ?'
  );
  const insertReceiptStmt = ledger.connection.prepare(`
    INSERT INTO payment_webhook_receipts
      (webhook_event_identifier, event_category, parcel_identifier, settled_amount, processing_outcome, received_epoch_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const selectParcelStmt = ledger.connection.prepare(
    'SELECT parcel_identifier, grand_total, payment_stage, lifecycle_stage FROM parcel_orders WHERE parcel_identifier = ?'
  );
  const markParcelPaidStmt = ledger.connection.prepare(`
    UPDATE parcel_orders
    SET payment_stage = 'SUCCEEDED',
        payment_event_reference = ?,
        paid_epoch_ms = ?,
        updated_epoch_ms = ?
    WHERE parcel_identifier = ?
  `);
  const markParcelPaymentFailedStmt = ledger.connection.prepare(`
    UPDATE parcel_orders
    SET payment_stage = 'FAILED',
        payment_event_reference = ?,
        updated_epoch_ms = ?
    WHERE parcel_identifier = ? AND payment_stage != 'SUCCEEDED'
  `);

  function ingestSignedWebhook({ rawBodyOctets, signatureHeaderLine }) {
    verifyPaymentWebhookSignature({
      signatureHeaderLine,
      rawBodyOctets,
      webhookSecretKey: settings.paymentWebhookSecret,
      toleranceWindowSeconds: settings.webhookToleranceSeconds,
    });

    let parsedWebhookBody;
    try {
      parsedWebhookBody = JSON.parse(rawBodyOctets.toString('utf8'));
    } catch {
      throw craftValidationFault('Webhook body must be valid JSON.');
    }

    const verifiedEnvelope = assertPlainObject(parsedWebhookBody, 'webhook payload');
    const webhookEventId = assertNonBlankText(verifiedEnvelope.id, 'id', 160);
    const eventCategory = assertNonBlankText(verifiedEnvelope.type, 'type', 100);
    const eventPayload = assertPlainObject(verifiedEnvelope.data, 'data');
    const targetParcelId = assertNonBlankText(eventPayload.order_id, 'data.order_id', 80);
    const reportedAmount = assertPositiveMoneyAmount(eventPayload.amount, 'data.amount');

    const processingOutcome = ledger.runAtomicTransaction(() => {
      const priorReceipt = selectReceiptStmt.get(webhookEventId);
      if (priorReceipt) {
        return {
          status: 'duplicate',
          idempotent: true,
          event_id: webhookEventId,
          order_id: priorReceipt.parcel_identifier,
          payment_status: priorReceipt.processing_outcome,
        };
      }

      const targetParcel = selectParcelStmt.get(targetParcelId);
      if (!targetParcel) {
        throw craftMissingResourceFault('ORDER_NOT_FOUND', `Order ${targetParcelId} referenced by webhook was not found.`);
      }

      const settlementEpochMs = Date.now();

      if (eventCategory === 'payment.succeeded') {
        const amountDiscrepancy = Math.abs(reportedAmount - targetParcel.grand_total);
        if (amountDiscrepancy > 0.01) {
          throw craftUnprocessableFault(
            'PAYMENT_AMOUNT_MISMATCH',
            `Webhook amount ${reportedAmount} does not match order total ${targetParcel.grand_total}.`,
            { expected_total: targetParcel.grand_total, received_amount: reportedAmount }
          );
        }

        insertReceiptStmt.run(
          webhookEventId,
          eventCategory,
          targetParcelId,
          reportedAmount,
          'SUCCEEDED',
          settlementEpochMs
        );
        markParcelPaidStmt.run(webhookEventId, settlementEpochMs, settlementEpochMs, targetParcelId);
        return {
          status: 'processed',
          idempotent: false,
          event_id: webhookEventId,
          order_id: targetParcelId,
          payment_status: 'SUCCEEDED',
        };
      }

      if (eventCategory === 'payment.failed') {
        insertReceiptStmt.run(
          webhookEventId,
          eventCategory,
          targetParcelId,
          reportedAmount,
          'FAILED',
          settlementEpochMs
        );
        markParcelPaymentFailedStmt.run(webhookEventId, settlementEpochMs, targetParcelId);
        return {
          status: 'processed',
          idempotent: false,
          event_id: webhookEventId,
          order_id: targetParcelId,
          payment_status: 'FAILED',
        };
      }

      insertReceiptStmt.run(
        webhookEventId,
        eventCategory,
        targetParcelId,
        reportedAmount,
        'IGNORED',
        settlementEpochMs
      );
      return {
        status: 'ignored',
        idempotent: false,
        event_id: webhookEventId,
        order_id: targetParcelId,
        payment_status: targetParcel.payment_stage,
      };
    });

    if (!processingOutcome.idempotent && processingOutcome.payment_status === 'SUCCEEDED') {
      trackingHub.publishParcelEvent(targetParcelId, 'payment', {
        order_id: targetParcelId,
        payment_status: 'SUCCEEDED',
        amount: reportedAmount,
        at: new Date().toISOString(),
      });
    }

    return processingOutcome;
  }

  return {
    ingestSignedWebhook,
  };
}

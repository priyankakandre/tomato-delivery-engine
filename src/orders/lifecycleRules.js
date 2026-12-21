import { craftConflictFault, craftForbiddenFault } from '../kernel/domainFaults.js';

export const LIFECYCLE_STAGES = Object.freeze([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const TERMINAL_STAGES = new Set(['DELIVERED', 'CANCELLED']);

const LEGAL_TRANSITION_MATRIX = Object.freeze({
  PLACED: Object.freeze(['ACCEPTED', 'CANCELLED']),
  ACCEPTED: Object.freeze(['READY', 'CANCELLED']),
  READY: Object.freeze(['PICKED_UP', 'CANCELLED']),
  PICKED_UP: Object.freeze(['DELIVERED', 'CANCELLED']),
  DELIVERED: Object.freeze([]),
  CANCELLED: Object.freeze([]),
});

export function listAllowedSuccessors(currentStage) {
  return LEGAL_TRANSITION_MATRIX[currentStage] || [];
}

export function validateLifecycleTransition({
  parcelSnapshot,
  requestedNextStage,
  callerPrincipal,
  customerCancelWindowSeconds,
}) {
  const currentStage = parcelSnapshot.lifecycle_stage;
  const allowedSuccessors = listAllowedSuccessors(currentStage);

  if (!allowedSuccessors.includes(requestedNextStage)) {
    throw craftConflictFault(
      'INVALID_STATE_TRANSITION',
      `Illegal order transition from ${currentStage} to ${requestedNextStage}.`,
      {
        from: currentStage,
        to: requestedNextStage,
        allowed: allowedSuccessors,
      }
    );
  }

  const isPrivilegedAdmin = callerPrincipal.actorRole === 'admin';
  const isOwningKitchen =
    callerPrincipal.actorRole === 'restaurant' &&
    callerPrincipal.actorIdentifier === parcelSnapshot.kitchen_identifier;
  const isOwningDiner =
    callerPrincipal.actorRole === 'customer' &&
    callerPrincipal.actorIdentifier === parcelSnapshot.diner_identifier;
  const isAssignedCourier =
    callerPrincipal.actorRole === 'rider' &&
    parcelSnapshot.assigned_courier_identifier !== null &&
    callerPrincipal.actorIdentifier === parcelSnapshot.assigned_courier_identifier;

  if (requestedNextStage === 'ACCEPTED') {
    if (!isOwningKitchen && !isPrivilegedAdmin) {
      throw craftForbiddenFault('Only the owning restaurant or admin can accept an order.');
    }
    if (parcelSnapshot.payment_stage !== 'SUCCEEDED') {
      throw craftConflictFault(
        'PAYMENT_REQUIRED',
        'Order cannot be accepted before payment succeeds.',
        { payment_status: parcelSnapshot.payment_stage }
      );
    }
  }

  if (requestedNextStage === 'READY') {
    if (!isOwningKitchen && !isPrivilegedAdmin) {
      throw craftForbiddenFault('Only the owning restaurant or admin can mark an order READY.');
    }
  }

  if (requestedNextStage === 'PICKED_UP') {
    if (!parcelSnapshot.assigned_courier_identifier) {
      throw craftConflictFault(
        'RIDER_NOT_ASSIGNED',
        'Cannot mark order PICKED_UP before a rider is assigned.'
      );
    }
    if (!isAssignedCourier && !isPrivilegedAdmin) {
      throw craftForbiddenFault('Only the assigned rider or admin can mark an order PICKED_UP.');
    }
  }

  if (requestedNextStage === 'DELIVERED') {
    if (!isAssignedCourier && !isPrivilegedAdmin) {
      throw craftForbiddenFault('Only the assigned rider or admin can mark an order DELIVERED.');
    }
  }

  if (requestedNextStage === 'CANCELLED') {
    if (currentStage === 'PLACED') {
      if (!isOwningDiner && !isOwningKitchen && !isPrivilegedAdmin) {
        throw craftForbiddenFault('You are not permitted to cancel this PLACED order.');
      }
    } else if (currentStage === 'ACCEPTED') {
      if (isOwningDiner) {
        const secondsSinceAccepted = Math.floor((Date.now() - (parcelSnapshot.accepted_epoch_ms || parcelSnapshot.updated_epoch_ms)) / 1000);
        if (secondsSinceAccepted > customerCancelWindowSeconds) {
          throw craftConflictFault(
            'CANCELLATION_WINDOW_CLOSED',
            `Customers may only cancel ACCEPTED orders within ${customerCancelWindowSeconds}s of acceptance.`,
            { elapsed_seconds: secondsSinceAccepted, window_seconds: customerCancelWindowSeconds }
          );
        }
      } else if (!isOwningKitchen && !isPrivilegedAdmin) {
        throw craftForbiddenFault('Only the customer (within window), restaurant, or admin can cancel.');
      }
    } else if (currentStage === 'READY') {
      if (!isOwningKitchen && !isPrivilegedAdmin) {
        throw craftForbiddenFault('Once READY, only the restaurant or admin can cancel an order.');
      }
    } else if (currentStage === 'PICKED_UP') {
      if (!isPrivilegedAdmin) {
        throw craftForbiddenFault('Once PICKED_UP, only an admin can cancel an order.');
      }
    }
  }
}

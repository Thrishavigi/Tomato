import type { AuthUser } from '../../lib/auth.js';
import { AppError, conflict, forbidden } from '../../lib/errors.js';

export const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] as const;
export type OrderStatus = (typeof STATUSES)[number];

// The only legal edges. Everything else is rejected with 409 ILLEGAL_TRANSITION.
export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'], // food is on the road: no cancellation
  DELIVERED: [],
  CANCELLED: [],
};

// Cancellation rules: who may cancel from which state.
const CANCEL_FROM: Record<string, OrderStatus[]> = {
  customer: ['PLACED', 'ACCEPTED'], // not after the kitchen has finished cooking
  restaurant: ['PLACED', 'ACCEPTED', 'READY'],
  admin: ['PLACED', 'ACCEPTED', 'READY'],
  rider: [],
};

export interface TransitionSubject {
  status: OrderStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  payment_status: 'PENDING' | 'PAID';
}

/** Throws if `user` may not move `order` to `to`. Pure function: easy to unit test. */
export function assertTransition(order: TransitionSubject, to: OrderStatus, user: AuthUser) {
  const isAdmin = user.role === 'admin';
  const ownsAsRestaurant = user.role === 'restaurant' && user.id === order.restaurant_id;
  const isAssignedRider = user.role === 'rider' && user.id === order.rider_id;
  const ownsAsCustomer = user.role === 'customer' && user.id === order.customer_id;

  if (!TRANSITIONS[order.status].includes(to)) {
    throw conflict('ILLEGAL_TRANSITION', `Cannot move order from ${order.status} to ${to}`, {
      from: order.status,
      to,
      allowed: TRANSITIONS[order.status],
    });
  }

  switch (to) {
    case 'ACCEPTED':
      if (!isAdmin && !ownsAsRestaurant) throw forbidden('Only the restaurant can accept this order');
      if (order.payment_status !== 'PAID')
        throw conflict('PAYMENT_REQUIRED', 'Order cannot be accepted until payment succeeds');
      return;
    case 'READY':
      if (!isAdmin && !ownsAsRestaurant) throw forbidden('Only the restaurant can mark this order ready');
      return;
    case 'PICKED_UP':
    case 'DELIVERED':
      if (!order.rider_id) throw conflict('RIDER_NOT_ASSIGNED', 'No rider has accepted this order yet');
      if (!isAdmin && !isAssignedRider) throw forbidden('Only the assigned rider can update this order');
      return;
    case 'CANCELLED': {
      const role = isAdmin ? 'admin' : ownsAsRestaurant ? 'restaurant' : ownsAsCustomer ? 'customer' : null;
      if (!role) throw forbidden('You cannot cancel this order');
      if (!CANCEL_FROM[role].includes(order.status)) {
        throw new AppError(409, 'CANCELLATION_NOT_ALLOWED', `A ${role} cannot cancel an order that is ${order.status}`);
      }
      return;
    }
    default:
      throw conflict('ILLEGAL_TRANSITION', `Unsupported target status ${to}`);
  }
}

export const TIMESTAMP_COLUMN: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

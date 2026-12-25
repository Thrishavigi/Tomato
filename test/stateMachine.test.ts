import { describe, expect, it } from 'vitest';
import { assertTransition, STATUSES, TRANSITIONS, type OrderStatus } from '../src/modules/orders/stateMachine.js';

const order = (status: OrderStatus, extra: Partial<{ rider_id: string | null; payment_status: 'PAID' | 'PENDING' }> = {}) => ({
  status,
  customer_id: 'c1',
  restaurant_id: 'r1',
  rider_id: 'd1',
  payment_status: 'PAID' as const,
  ...extra,
});
const admin = { id: 'a', role: 'admin' as const };
const code = (fn: () => void) => {
  try {
    fn();
    return 'OK';
  } catch (e: any) {
    return e.code;
  }
};

describe('order state machine', () => {
  it('rejects every edge not in the transition table', () => {
    for (const from of STATUSES) {
      for (const to of STATUSES) {
        const legal = TRANSITIONS[from].includes(to);
        const result = code(() => assertTransition(order(from), to, admin));
        if (!legal) expect(result, `${from} -> ${to}`).toBe('ILLEGAL_TRANSITION');
        else expect(result, `${from} -> ${to}`).toBe('OK');
      }
    }
  });

  it('cannot accept before payment', () => {
    expect(code(() => assertTransition(order('PLACED', { payment_status: 'PENDING' }), 'ACCEPTED', { id: 'r1', role: 'restaurant' }))).toBe('PAYMENT_REQUIRED');
  });

  it('only the owning restaurant accepts / marks ready', () => {
    expect(code(() => assertTransition(order('PLACED'), 'ACCEPTED', { id: 'r2', role: 'restaurant' }))).toBe('FORBIDDEN');
    expect(code(() => assertTransition(order('ACCEPTED'), 'READY', { id: 'c1', role: 'customer' }))).toBe('FORBIDDEN');
  });

  it('only the assigned rider picks up / delivers', () => {
    expect(code(() => assertTransition(order('READY'), 'PICKED_UP', { id: 'd2', role: 'rider' }))).toBe('FORBIDDEN');
    expect(code(() => assertTransition(order('READY', { rider_id: null }), 'PICKED_UP', admin))).toBe('RIDER_NOT_ASSIGNED');
    expect(code(() => assertTransition(order('READY'), 'PICKED_UP', { id: 'd1', role: 'rider' }))).toBe('OK');
  });

  it('cancellation rules', () => {
    const cust = { id: 'c1', role: 'customer' as const };
    expect(code(() => assertTransition(order('ACCEPTED'), 'CANCELLED', cust))).toBe('OK');
    expect(code(() => assertTransition(order('READY'), 'CANCELLED', cust))).toBe('CANCELLATION_NOT_ALLOWED');
    expect(code(() => assertTransition(order('READY'), 'CANCELLED', { id: 'r1', role: 'restaurant' }))).toBe('OK');
    expect(code(() => assertTransition(order('PICKED_UP'), 'CANCELLED', admin))).toBe('ILLEGAL_TRANSITION');
    expect(code(() => assertTransition(order('PLACED'), 'CANCELLED', { id: 'c2', role: 'customer' }))).toBe('FORBIDDEN');
  });
});

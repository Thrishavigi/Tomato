// Deterministic delay classifier. Used by ops (/api/admin/delays) and exposed to the
// support LLM as a tool, so "why is it late?" is answered from real timestamps, not guessed.

export type DelayCode =
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_ACCEPT_DELAY'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDERS_DECLINING'
  | 'RIDER_PICKUP_DELAY'
  | 'RIDER_SIGNAL_LOST'
  | 'IN_TRANSIT_DELAY';

export interface DelayInput {
  status: string;
  payment_status: string;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  promised_at: Date;
  prep_minutes: number;
  rider_id: string | null;
  offers_expired: number;
  offers_rejected: number;
  rider_last_seen_ms: number | null; // ms since last ping
  eta_seconds: number | null;
}

export interface DelayReport {
  is_late: boolean;
  minutes_late: number; // projected (ETA vs promise) for active orders, actual for delivered
  promised_at: string;
  primary_reason: DelayCode | 'ON_TIME' | 'NONE';
  reasons: Array<{ code: DelayCode; detail: string }>;
}

const min = (ms: number) => Math.round(ms / 60000);

export function classifyDelay(o: DelayInput, now = new Date()): DelayReport {
  const reasons: DelayReport['reasons'] = [];
  const since = (d: Date | null) => (d ? now.getTime() - d.getTime() : 0);

  if (o.status === 'PLACED' && o.payment_status !== 'PAID' && since(o.created_at) > 3 * 60000) {
    reasons.push({ code: 'PAYMENT_PENDING', detail: `Payment not confirmed ${min(since(o.created_at))} min after ordering` });
  }
  if (o.status === 'PLACED' && o.paid_at && since(o.paid_at) > 5 * 60000) {
    reasons.push({ code: 'RESTAURANT_ACCEPT_DELAY', detail: `Restaurant has not accepted ${min(since(o.paid_at))} min after payment` });
  }
  if (o.status === 'ACCEPTED' && o.accepted_at) {
    const over = since(o.accepted_at) - o.prep_minutes * 60000;
    if (over > 5 * 60000) reasons.push({ code: 'KITCHEN_PREP_DELAY', detail: `Food is ${min(over)} min past the ${o.prep_minutes}-min prep estimate` });
  }
  if (o.status === 'READY' && !o.rider_id) {
    if (o.offers_expired + o.offers_rejected >= 2) {
      reasons.push({ code: 'RIDERS_DECLINING', detail: `${o.offers_expired} offers timed out and ${o.offers_rejected} were declined` });
    }
    if (since(o.ready_at) > 2 * 60000) {
      reasons.push({ code: 'NO_RIDER_AVAILABLE', detail: `Food ready for ${min(since(o.ready_at))} min with no rider assigned` });
    }
  }
  if (o.status === 'READY' && o.rider_id && since(o.assigned_at) > 15 * 60000) {
    reasons.push({ code: 'RIDER_PICKUP_DELAY', detail: `Rider assigned ${min(since(o.assigned_at))} min ago but has not picked up` });
  }
  if (['READY', 'PICKED_UP'].includes(o.status) && o.rider_id && o.rider_last_seen_ms !== null && o.rider_last_seen_ms > 60000) {
    reasons.push({ code: 'RIDER_SIGNAL_LOST', detail: `No location from the rider for ${Math.round(o.rider_last_seen_ms / 1000)} s` });
  }

  let projectedEnd: number;
  if (o.status === 'DELIVERED' && o.delivered_at) projectedEnd = o.delivered_at.getTime();
  else if (o.status === 'CANCELLED') projectedEnd = now.getTime();
  else projectedEnd = now.getTime() + (o.eta_seconds ?? 0) * 1000;

  const lateMs = projectedEnd - o.promised_at.getTime();
  const isLate = o.status !== 'CANCELLED' && lateMs > 60000;

  if (o.status === 'PICKED_UP' && isLate && reasons.length === 0) {
    reasons.push({ code: 'IN_TRANSIT_DELAY', detail: 'Rider has the food but the trip is taking longer than estimated' });
  }

  return {
    is_late: isLate,
    minutes_late: isLate ? min(lateMs) : 0,
    promised_at: o.promised_at.toISOString(),
    primary_reason: reasons[0]?.code ?? (o.status === 'CANCELLED' ? 'NONE' : 'ON_TIME'),
    reasons,
  };
}

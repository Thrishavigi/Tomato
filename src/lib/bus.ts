// In-process pub/sub for tracking events, keyed by order id.
// We deploy one instance, so an in-memory bus is enough. With several API instances,
// swap publish/subscribe for Redis PUBLISH/SUBSCRIBE on channel `order:<id>`;
// the callers do not change.

export interface TrackingEvent {
  type: 'status' | 'location' | 'offer';
  data: Record<string, unknown>;
}

type Listener = (e: TrackingEvent) => void;

const listeners = new Map<string, Set<Listener>>();

export const bus = {
  subscribe(orderId: string, fn: Listener): () => void {
    let set = listeners.get(orderId);
    if (!set) listeners.set(orderId, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) listeners.delete(orderId);
    };
  },
  publish(orderId: string, e: TrackingEvent) {
    listeners.get(orderId)?.forEach((fn) => {
      try {
        fn(e);
      } catch {
        /* a broken subscriber must not break the publisher */
      }
    });
  },
  hasSubscribers(orderId: string): boolean {
    return (listeners.get(orderId)?.size ?? 0) > 0;
  },
  subscriberCount(): number {
    let n = 0;
    listeners.forEach((s) => (n += s.size));
    return n;
  },
};

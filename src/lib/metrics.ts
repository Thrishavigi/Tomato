// Minimal Prometheus metrics, no dependency. Counters and histograms live in this process's
// memory (one instance on Render); gauges are read fresh from Postgres/Redis on each scrape.
// With several instances Prometheus scrapes each one and sums them, which is how it is meant
// to work.

type Labels = Record<string, string | number | boolean>;

const counters = new Map<string, { help: string; values: Map<string, number> }>();
const histograms = new Map<string, { help: string; buckets: number[]; series: Map<string, { counts: number[]; sum: number; count: number }> }>();

const labelKey = (labels?: Labels) =>
  labels
    ? Object.keys(labels)
        .sort()
        .map((k) => `${k}="${String(labels[k]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
        .join(',')
    : '';

export function defineCounter(name: string, help: string) {
  if (!counters.has(name)) counters.set(name, { help, values: new Map() });
  return (labels?: Labels, by = 1) => {
    const c = counters.get(name)!;
    const k = labelKey(labels);
    c.values.set(k, (c.values.get(k) ?? 0) + by);
  };
}

export function defineHistogram(name: string, help: string, buckets: number[]) {
  if (!histograms.has(name)) histograms.set(name, { help, buckets, series: new Map() });
  return (value: number, labels?: Labels) => {
    const h = histograms.get(name)!;
    const k = labelKey(labels);
    let s = h.series.get(k);
    if (!s) h.series.set(k, (s = { counts: h.buckets.map(() => 0), sum: 0, count: 0 }));
    h.buckets.forEach((b, i) => {
      if (value <= b) s!.counts[i]++;
    });
    s.sum += value;
    s.count++;
  };
}

/** Prometheus text exposition format (version 0.0.4). */
export function render(gauges: Array<{ name: string; help: string; values: Array<{ labels?: Labels; value: number }> }>): string {
  const out: string[] = [];
  const braces = (k: string, extra = '') => {
    const inner = [k, extra].filter(Boolean).join(',');
    return inner ? `{${inner}}` : '';
  };
  for (const [name, c] of counters) {
    out.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
    if (c.values.size === 0) out.push(`${name} 0`);
    for (const [k, v] of c.values) out.push(`${name}${braces(k)} ${v}`);
  }
  for (const [name, h] of histograms) {
    out.push(`# HELP ${name} ${h.help}`, `# TYPE ${name} histogram`);
    for (const [k, s] of h.series) {
      h.buckets.forEach((b, i) => out.push(`${name}_bucket${braces(k, `le="${b}"`)} ${s.counts[i]}`));
      out.push(`${name}_bucket${braces(k, 'le="+Inf"')} ${s.count}`, `${name}_sum${braces(k)} ${s.sum}`, `${name}_count${braces(k)} ${s.count}`);
    }
  }
  for (const g of gauges) {
    out.push(`# HELP ${g.name} ${g.help}`, `# TYPE ${g.name} gauge`);
    for (const v of g.values) out.push(`${g.name}${braces(labelKey(v.labels))} ${v.value}`);
  }
  return out.join('\n') + '\n';
}

// ---- the metrics this service records ----
export const m = {
  http: defineCounter('tomato_http_requests_total', 'HTTP requests by method, route and status code'),
  offersCreated: defineCounter('tomato_offers_created_total', 'Offers sent to riders'),
  offersAccepted: defineCounter('tomato_offers_accepted_total', 'Offers accepted (order assigned)'),
  offersExpired: defineCounter('tomato_offers_expired_total', 'Offers that timed out after 30 s'),
  offersRejected: defineCounter('tomato_offers_rejected_total', 'Offers declined by the rider'),
  acceptConflicts: defineCounter('tomato_accept_conflicts_total', 'Accept attempts refused (late, taken, at capacity)'),
  dispatchNoRider: defineCounter('tomato_dispatch_no_rider_total', 'Dispatch runs that found no free rider'),
  ridersReassigned: defineCounter('tomato_orders_reassigned_total', 'Orders taken back from a rider who went silent before pickup'),
  pings: defineCounter('tomato_location_pings_total', 'Rider location pings stored'),
  pingsThrottled: defineCounter('tomato_location_pings_throttled_total', 'Rider location pings refused by the ping-rate guard'),
  webhooks: defineCounter('tomato_payment_webhooks_total', 'Payment webhooks by outcome'),
  support: defineCounter('tomato_support_answers_total', 'Support answers by source (llm / rules)'),
  timeToAssign: defineHistogram('tomato_time_to_assign_seconds', 'Time from READY to a rider accepting', [1, 2, 5, 10, 30, 60, 120, 300]),
};

import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import type { AuthUser } from '../../lib/auth.js';
import { getOrderForUser } from '../orders/service.js';
import { TOOL_DEFS, runTool } from './tools.js';
import type { DelayReport } from './delay.js';

// Support assistant. BOTH paths answer through the same tool calls on real order data:
//  - LLM path (ANTHROPIC_API_KEY set): Claude decides which tools to call, then writes the answer.
//  - Planner path (no key, API error, refusal, or an answer that fails the grounding checks):
//    a fixed plan calls the tools (list_my_orders -> get_order_status -> get_rider_location ->
//    classify_delay) and the answer is composed ONLY from their outputs.
// Every response carries the tool-call trace, so any reader can see where each fact came from.
//
// "Never invent a status" is enforced three ways:
//  1. `status` in the response is read from the database, never taken from model text.
//  2. An LLM answer is used only if the model called get_order_status / classify_delay for that order.
//  3. An LLM answer that claims a lifecycle state the order is not in (e.g. "has been delivered"
//     while the order is READY) is discarded and the planner answers instead.

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Answer questions like "where is my order?" and "why is it late?".
Rules:
- Never state an order status, rider position, ETA or delay reason unless it came from a tool result in this conversation. If you did not get it from a tool, call the tool.
- Always call get_order_status before describing an order. For "late"/"delay" questions also call classify_delay. Use get_rider_location when a rider is assigned.
- If no order id is given, call list_my_orders and use the most recent active (not DELIVERED/CANCELLED) order.
- Give times in minutes from now and as clock time in IST (Asia/Kolkata).
- Be brief: 1-3 sentences, friendly, no markdown. Do not mention tool names or internal codes.
- If a tool returns an error (not found / not yours), say you could not find that order for this account.`;

let client: Anthropic | null = null;
function anthropic(): Anthropic | null {
  if (!config.anthropicApiKey) return null;
  return (client ??= new Anthropic({ apiKey: config.anthropicApiKey }));
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  output?: unknown;
  error?: string;
}

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  status: string | null; // straight from the DB, never from the model
  intent: 'where' | 'late';
  delay: DelayReport | null;
  source: 'llm' | 'rules';
  tools_used: string[];
  tool_calls: ToolCall[];
  fallback_reason?: string;
}

const LATE_RE = /\b(late|delay|delayed|slow|taking (so )?long|still not|why|hasn'?t (come|arrived)|not (here|arrived))\b/i;

const fmtTime = (d: string | Date) =>
  new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const mins = (s: number) => Math.max(1, Math.round(s / 60));
const km = (m: number) => (m / 1000).toFixed(1);

/** Runs a tool through the same access-checked code the LLM uses, recording the call. */
async function call(user: AuthUser, trace: ToolCall[], name: string, input: Record<string, unknown> = {}) {
  try {
    const output = await runTool(user, name, input);
    trace.push({ name, input, output });
    return output as any;
  } catch (err) {
    trace.push({ name, input, error: (err as Error).message });
    throw err;
  }
}

// ---------------------------------------------------------------- planner path

export async function rulesAnswer(user: AuthUser, question: string, orderId?: string, fallbackReason?: string): Promise<SupportAnswer> {
  const intent: SupportAnswer['intent'] = LATE_RE.test(question) ? 'late' : 'where';
  const trace: ToolCall[] = [];
  const base = { intent, source: 'rules' as const, tool_calls: trace, ...(fallbackReason ? { fallback_reason: fallbackReason } : {}) };

  let id = orderId;
  if (!id) {
    const orders = (await call(user, trace, 'list_my_orders')) as Array<{ id: string; status: string }>;
    id = (orders.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? orders[0])?.id;
    if (!id) {
      return { ...base, answer: "I couldn't find any orders on your account.", order_id: null, status: null, delay: null, tools_used: trace.map((t) => t.name) };
    }
  }

  const s = await call(user, trace, 'get_order_status', { order_id: id });
  const loc = s.rider_assigned && ['READY', 'PICKED_UP'].includes(s.status) ? await call(user, trace, 'get_rider_location', { order_id: id }) : null;
  const delay = (await call(user, trace, 'classify_delay', { order_id: id })) as DelayReport;

  const etaTxt = s.eta ? `about ${mins(s.eta.eta_seconds)} min (around ${fmtTime(s.eta.eta_at)})` : '';
  const near = (key: 'distance_to_restaurant_m' | 'distance_to_customer_m') =>
    loc?.location_known !== false && loc?.[key] !== undefined ? ` ${km(loc[key])} km away` : '';

  let where: string;
  switch (s.status) {
    case 'PLACED':
      where = s.payment_status === 'PAID'
        ? 'Payment is confirmed and we are waiting for the restaurant to accept your order.'
        : 'Your order is placed, but we have not received payment confirmation yet.';
      break;
    case 'ACCEPTED':
      where = `The restaurant is preparing your food. Expected delivery in ${etaTxt}.`;
      break;
    case 'READY':
      where = s.rider_assigned
        ? `Your food is ready and your rider is on the way to the restaurant${near('distance_to_restaurant_m') ? ',' + near('distance_to_restaurant_m') : ''}. Expected delivery in ${etaTxt}.`
        : `Your food is ready and we are assigning the nearest available rider. Expected delivery in ${etaTxt}.`;
      break;
    case 'PICKED_UP':
      where = `Your rider has picked up your order${near('distance_to_customer_m') ? ' and is' + near('distance_to_customer_m') : ''}. Expected arrival in ${etaTxt}.`;
      break;
    case 'DELIVERED':
      where = `Your order was delivered at ${fmtTime(s.timestamps.delivered_at)}.`;
      break;
    default:
      where = `Your order was cancelled${s.cancel_reason ? ` (${s.cancel_reason})` : ''}.`;
  }

  let answer = where;
  if (intent === 'late') {
    const why = delay.reasons.map((r) => r.detail.charAt(0).toLowerCase() + r.detail.slice(1)).join('; ');
    if (s.status === 'DELIVERED' || s.status === 'CANCELLED') {
      answer = where + (delay.is_late ? ` It arrived ${delay.minutes_late} min after the promised time.` : '');
    } else if (delay.is_late) {
      answer = `Sorry, your order is running about ${delay.minutes_late} min late${why ? `: ${why}` : ''}. ${where}`;
    } else if (why) {
      answer = `Your order is not late yet (promised by ${fmtTime(delay.promised_at)}), but there is a hold-up: ${why}. ${where}`;
    } else {
      answer = `Your order is on track for the promised time of ${fmtTime(delay.promised_at)}. ${where}`;
    }
  }
  return { ...base, answer, order_id: id, status: s.status, delay, tools_used: trace.map((t) => t.name) };
}

// ---------------------------------------------------------------- grounding check

// Claims that only make sense in certain states. If the model writes one of these while the
// database says otherwise, the answer is invented and gets discarded.
const CLAIMS: Array<{ re: RegExp; allowed: string[] }> = [
  { re: /\b(has been|was|been|got|already) delivered\b|\bdelivered (at|already|earlier)\b/i, allowed: ['DELIVERED'] },
  { re: /\b(has been|was|been) cancell?ed\b/i, allowed: ['CANCELLED'] },
  { re: /\b(has|have|already) picked up\b|\bout for delivery\b|\bon (the|its|their) way to you\b/i, allowed: ['PICKED_UP', 'DELIVERED'] },
];

export function contradictsStatus(answer: string, status: string): string | null {
  for (const c of CLAIMS) if (c.re.test(answer) && !c.allowed.includes(status)) return `answer implies ${c.allowed.join('/')} but order is ${status}`;
  return null;
}

// ---------------------------------------------------------------- LLM path

export async function ask(user: AuthUser, question: string, orderId?: string): Promise<SupportAnswer> {
  const intent: SupportAnswer['intent'] = LATE_RE.test(question) ? 'late' : 'where';
  if (orderId) await getOrderForUser(user, orderId); // 403/404 early, before spending tokens

  const ai = anthropic();
  if (!ai) return rulesAnswer(user, question, orderId, 'no_api_key');

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: orderId ? `Order id: ${orderId}\nQuestion: ${question}` : `Question: ${question}` },
  ];
  const trace: ToolCall[] = [];
  const grounded = new Set<string>();
  let lastOrderId: string | null = orderId ?? null;
  let reason = 'no_answer';

  try {
    for (let turn = 0; turn < 6; turn++) {
      const res = await ai.beta.messages.create({
        model: config.supportModel,
        max_tokens: 2000,
        system: SYSTEM,
        tools: TOOL_DEFS,
        messages,
        output_config: { effort: 'low' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });

      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') {
        reason = res.stop_reason;
        break;
      }

      if (res.stop_reason === 'tool_use') {
        messages.push({ role: 'assistant', content: res.content }); // keep blocks unchanged (thinking included)
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const block of res.content) {
          if (block.type !== 'tool_use') continue;
          const input = (block.input ?? {}) as Record<string, unknown>;
          try {
            const out = await call(user, trace, block.name, input);
            if (typeof input.order_id === 'string') {
              lastOrderId = input.order_id;
              if (block.name === 'get_order_status' || block.name === 'classify_delay') grounded.add(input.order_id);
            }
            results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(out) });
          } catch (err) {
            results.push({ type: 'tool_result', tool_use_id: block.id, content: `Error: ${(err as Error).message}`, is_error: true });
          }
        }
        messages.push({ role: 'user', content: results });
        continue;
      }

      const text = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join(' ').trim();
      if (!text || !lastOrderId || !grounded.has(lastOrderId)) {
        reason = 'ungrounded_answer';
        break;
      }
      // Re-read the truth now (not the model's copy) and check the answer against it.
      const s = await call(user, trace, 'get_order_status', { order_id: lastOrderId });
      const contradiction = contradictsStatus(text, s.status);
      if (contradiction) {
        reason = `contradiction: ${contradiction}`;
        break;
      }
      const delay = (await call(user, trace, 'classify_delay', { order_id: lastOrderId })) as DelayReport;
      return { answer: text, order_id: lastOrderId, status: s.status, intent, delay, source: 'llm', tools_used: trace.map((t) => t.name), tool_calls: trace };
    }
  } catch (err) {
    // Network / auth / rate limit: degrade to the planner, never to an invented answer.
    reason = err instanceof Anthropic.APIError ? `api_error_${err.status}` : 'api_error';
    console.error('support LLM failed, using planner:', err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err);
  }
  // Fall back to the user's own order (orderId) or the last order the model looked up *successfully*.
  const fallbackOrder = orderId ?? (lastOrderId && grounded.has(lastOrderId) ? lastOrderId : undefined);
  return rulesAnswer(user, question, fallbackOrder, reason);
}

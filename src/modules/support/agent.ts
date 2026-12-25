import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';
import type { AuthUser } from '../../lib/auth.js';
import { getOrderForUser, etaFor, listOrdersForUser, type OrderRow } from '../orders/service.js';
import { getLocation } from '../riders/locationStore.js';
import { haversineM } from '../../lib/geo.js';
import { TOOL_DEFS, runTool, delayReportFor } from './tools.js';
import type { DelayReport } from './delay.js';

// Support assistant. Two paths, same tools, same data:
//  - LLM path (ANTHROPIC_API_KEY set): Claude answers via tool calls on real order data.
//  - Rules path (no key, API error, or the model skipped the tools): templated answer.
// Grounding guarantee: the response's `status` field always comes from the database, and an
// LLM answer is only used if the model actually called get_order_status / classify_delay
// for that order in this conversation.

const SYSTEM = `You are Tomato's customer support assistant for food delivery orders.
Answer questions like "where is my order?" and "why is it late?".
Rules:
- Never state an order status, rider position, ETA or delay reason unless it came from a tool result in this conversation. If you did not get it from a tool, call the tool.
- Always call get_order_status before describing an order. For "late"/"delay" questions also call classify_delay.
- If no order id is given, call list_my_orders and use the most recent active (not DELIVERED/CANCELLED) order.
- Give times in minutes from now and as clock time in IST (Asia/Kolkata).
- Be brief: 1-3 sentences, friendly, no markdown. Do not mention tool names or internal codes.
- If a tool returns an error (not found / not yours), say you could not find that order for this account.`;

let client: Anthropic | null = null;
function anthropic(): Anthropic | null {
  if (!config.anthropicApiKey) return null;
  return (client ??= new Anthropic({ apiKey: config.anthropicApiKey }));
}

export interface SupportAnswer {
  answer: string;
  order_id: string | null;
  status: string | null; // straight from the DB, never from the model
  intent: 'where' | 'late';
  delay: DelayReport | null;
  source: 'llm' | 'rules';
  tools_used: string[];
}

const LATE_RE = /\b(late|delay|delayed|slow|taking (so )?long|still not|why|where'?s? .* (been|taking))\b/i;

function fmtTime(d: string | Date) {
  return new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

async function pickOrder(user: AuthUser, orderId?: string): Promise<OrderRow | null> {
  if (orderId) return getOrderForUser(user, orderId);
  const rows = await listOrdersForUser(user, undefined, 10);
  return rows.find((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)) ?? rows[0] ?? null;
}

/** Template answer built only from DB values. */
export async function rulesAnswer(user: AuthUser, question: string, orderId?: string): Promise<SupportAnswer> {
  const intent = LATE_RE.test(question) ? 'late' : 'where';
  const o = await pickOrder(user, orderId);
  if (!o) {
    return { answer: "I couldn't find any orders on your account.", order_id: null, status: null, intent, delay: null, source: 'rules', tools_used: ['list_my_orders'] };
  }
  const [eta, delay, loc] = await Promise.all([etaFor(o), delayReportFor(o), o.rider_id ? getLocation(o.rider_id) : null]);
  const etaTxt = eta ? `about ${Math.max(1, Math.round(eta.eta_seconds / 60))} min (around ${fmtTime(eta.eta_at)})` : '';
  const km = (m: number) => (m / 1000).toFixed(1);

  let where: string;
  switch (o.status) {
    case 'PLACED':
      where = o.payment_status === 'PAID'
        ? 'Payment is confirmed and we are waiting for the restaurant to accept your order.'
        : 'Your order is placed, but we have not received payment confirmation yet.';
      break;
    case 'ACCEPTED':
      where = `The restaurant is preparing your food. Expected delivery in ${etaTxt}.`;
      break;
    case 'READY':
      where = o.rider_id
        ? `Your food is ready and your rider is on the way to the restaurant${loc ? `, ${km(haversineM(loc, { lat: o.pickup_lat, lng: o.pickup_lng }))} km away` : ''}. Expected delivery in ${etaTxt}.`
        : `Your food is ready and we are assigning a rider. Expected delivery in ${etaTxt}.`;
      break;
    case 'PICKED_UP':
      where = `Your rider has picked up your order${loc ? ` and is ${km(haversineM(loc, { lat: o.dropoff_lat, lng: o.dropoff_lng }))} km away` : ''}. Expected arrival in ${etaTxt}.`;
      break;
    case 'DELIVERED':
      where = `Your order was delivered at ${fmtTime(o.delivered_at!)}.`;
      break;
    default:
      where = `Your order was cancelled${o.cancel_reason ? ` (${o.cancel_reason})` : ''}.`;
  }

  let answer = where;
  if (intent === 'late') {
    if (o.status === 'DELIVERED' || o.status === 'CANCELLED') {
      answer = where + (delay.is_late ? ` It arrived ${delay.minutes_late} min after the promised time.` : '');
    } else if (!delay.is_late) {
      answer = `Your order is on track for the promised time of ${fmtTime(delay.promised_at)}. ${where}`;
    } else {
      const why = delay.reasons.length ? delay.reasons.map((r) => r.detail).join('; ') : 'it is taking longer than estimated';
      answer = `Sorry, your order is running about ${delay.minutes_late} min late: ${why}. ${where}`;
    }
  }
  return { answer, order_id: o.id, status: o.status, intent, delay, source: 'rules', tools_used: ['get_order_status', 'classify_delay'] };
}

export async function ask(user: AuthUser, question: string, orderId?: string): Promise<SupportAnswer> {
  const intent: SupportAnswer['intent'] = LATE_RE.test(question) ? 'late' : 'where';
  if (orderId) await getOrderForUser(user, orderId); // 403/404 early, before spending tokens

  const ai = anthropic();
  if (!ai) return rulesAnswer(user, question, orderId);

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    { role: 'user', content: orderId ? `Order id: ${orderId}\nQuestion: ${question}` : `Question: ${question}` },
  ];
  const toolsUsed: string[] = [];
  const groundedOrders = new Set<string>();
  let lastOrderId: string | null = orderId ?? null;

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

      if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') break;

      if (res.stop_reason === 'tool_use') {
        messages.push({ role: 'assistant', content: res.content }); // keep blocks unchanged (thinking included)
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const block of res.content) {
          if (block.type !== 'tool_use') continue;
          toolsUsed.push(block.name);
          const input = (block.input ?? {}) as Record<string, unknown>;
          try {
            const out = await runTool(user, block.name, input);
            if (typeof input.order_id === 'string') {
              lastOrderId = input.order_id;
              if (block.name === 'get_order_status' || block.name === 'classify_delay') groundedOrders.add(input.order_id);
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
      if (!text || !lastOrderId || !groundedOrders.has(lastOrderId)) break; // ungrounded: do not trust it

      const o = await getOrderForUser(user, lastOrderId);
      const delay = await delayReportFor(o);
      return { answer: text, order_id: o.id, status: o.status, intent, delay, source: 'llm', tools_used: toolsUsed };
    }
  } catch (err) {
    // Network / rate limit / API error: degrade to the rules path, never to an invented answer.
    console.error('support LLM failed, using rules:', err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : err);
  }
  return rulesAnswer(user, question, orderId ?? lastOrderId ?? undefined);
}

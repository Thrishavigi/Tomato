import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { config } from '../../config.js';
import type { AuthUser } from '../../lib/auth.js';
import { getOrderForUser } from '../orders/service.js';
import { TOOL_DEFS, runTool } from './tools.js';
import type { DelayReport } from './delay.js';

// Support assistant. BOTH paths answer through the same tool calls on real order data:
//  - LLM path (ANTHROPIC_API_KEY -> Claude, else OPENAI_API_KEY -> OpenAI): the model decides which
//    tools to call, then writes the answer.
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
- For times, use ONLY the ready-made fields eta_minutes, eta_time_ist, promised_time_ist, delivered_time_ist exactly as given (they are already IST). Never convert or compute times from the ISO timestamps.
- Whether the order is late comes ONLY from classify_delay (is_late, minutes_late, reasons). Never judge lateness yourself.
- Be brief: 1-3 sentences, friendly, no markdown. Do not mention tool names or internal codes.
- If a tool returns an error (not found / not yours), say you could not find that order for this account.`;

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
  model?: string; // provider/model that wrote an LLM answer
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

// Shared by both providers: one access-checked tool executor and one grounding record.
interface Session {
  user: AuthUser;
  trace: ToolCall[];
  grounded: Set<string>; // orders whose status the model actually looked up
  lastOrderId: string | null;
  model?: string; // model that actually answered (after any fallback)
}

async function execTool(sess: Session, name: string, input: Record<string, unknown>) {
  try {
    const out = await call(sess.user, sess.trace, name, input);
    if (typeof input.order_id === 'string') {
      sess.lastOrderId = input.order_id;
      if (name === 'get_order_status' || name === 'classify_delay') sess.grounded.add(input.order_id);
    }
    return { content: JSON.stringify(out), isError: false };
  } catch (err) {
    return { content: `Error: ${(err as Error).message}`, isError: true };
  }
}

type LoopResult = { text: string } | { reason: string };
const MAX_TURNS = 6;

/** Claude: Messages API tool-use loop. */
async function claudeLoop(ai: Anthropic, sess: Session, userText: string): Promise<LoopResult> {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: userText }];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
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
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return { reason: res.stop_reason };
    if (res.stop_reason === 'tool_use') {
      messages.push({ role: 'assistant', content: res.content }); // keep blocks unchanged (thinking included)
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const block of res.content) {
        if (block.type !== 'tool_use') continue;
        const r = await execTool(sess, block.name, (block.input ?? {}) as Record<string, unknown>);
        results.push({ type: 'tool_result', tool_use_id: block.id, content: r.content, ...(r.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
      continue;
    }
    return { text: res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join(' ').trim() };
  }
  return { reason: 'too_many_turns' };
}

/** OpenAI: Chat Completions function-calling loop, same tools and schemas. */
async function openaiLoop(oa: OpenAI, sess: Session, userText: string): Promise<LoopResult> {
  const tools: OpenAI.Chat.ChatCompletionTool[] = TOOL_DEFS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: SYSTEM },
    { role: 'user', content: userText },
  ];
  // Model fallback: on overload / rate limit / unknown model, move to the next model in OPENAI_MODEL.
  // A model that just failed is skipped for 60 s by every request, not retried each time.
  const available = config.openaiModels.filter((m) => (modelCooldown.get(m) ?? 0) < Date.now());
  const models = available.length ? available : [...config.openaiModels];
  const effort = config.openaiReasoningEffort || (models[0].startsWith('gpt-5') ? 'low' : '');
  const create = async () => {
    for (;;) {
      const model = models[0];
      try {
        return await oa.chat.completions.create({
          model,
          messages,
          tools,
          max_tokens: 2000, // widely supported by OpenAI-compatible APIs
          ...(effort ? { reasoning_effort: effort as OpenAI.ReasoningEffort } : {}),
        });
      } catch (err) {
        const status = (err as { status?: number }).status ?? 0;
        if ([404, 429, 500, 502, 503].includes(status)) modelCooldown.set(model, Date.now() + 60000);
        if (models.length > 1 && [404, 429, 500, 502, 503].includes(status)) {
          console.warn(`support LLM model ${model} unavailable (${status}), trying ${models[1]}`);
          models.shift();
          continue;
        }
        throw err;
      }
    }
  };
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const res = await create();
    sess.model = res.model ?? models[0];
    const choice = res.choices[0];
    if (choice.finish_reason === 'length') return { reason: 'max_tokens' };
    if (choice.finish_reason === 'content_filter') return { reason: 'refusal' };
    const msg = choice.message;
    const calls = (msg.tool_calls ?? []).filter((c) => c.type === 'function');
    if (calls.length) {
      messages.push(msg);
      for (const c of calls) {
        let input: Record<string, unknown> = {};
        try {
          input = JSON.parse(c.function.arguments || '{}');
        } catch {
          messages.push({ role: 'tool', tool_call_id: c.id, content: 'Error: arguments were not valid JSON' });
          continue;
        }
        const r = await execTool(sess, c.function.name, input);
        messages.push({ role: 'tool', tool_call_id: c.id, content: r.content });
      }
      continue;
    }
    return { text: (msg.content ?? '').trim() };
  }
  return { reason: 'too_many_turns' };
}

const modelCooldown = new Map<string, number>();

let anthropicClient: Anthropic | null = null;
let openaiClient: OpenAI | null = null;

/** Claude when ANTHROPIC_API_KEY is set, else OpenAI when OPENAI_API_KEY is set, else none. */
export function llmProvider(): { name: 'anthropic' | 'openai'; model: string } | null {
  if (config.anthropicApiKey) return { name: 'anthropic', model: config.supportModel };
  if (config.openaiApiKey) return { name: 'openai', model: config.openaiModels[0] };
  return null;
}

export async function ask(user: AuthUser, question: string, orderId?: string): Promise<SupportAnswer> {
  const intent: SupportAnswer['intent'] = LATE_RE.test(question) ? 'late' : 'where';
  if (orderId) await getOrderForUser(user, orderId); // 403/404 early, before spending tokens

  const provider = llmProvider();
  if (!provider) return rulesAnswer(user, question, orderId, 'no_api_key');

  const sess: Session = { user, trace: [], grounded: new Set(), lastOrderId: orderId ?? null };
  const userText = orderId ? `Order id: ${orderId}\nQuestion: ${question}` : `Question: ${question}`;
  let reason: string;

  try {
    const loop =
      provider.name === 'anthropic'
        ? claudeLoop((anthropicClient ??= new Anthropic({ apiKey: config.anthropicApiKey })), sess, userText)
        : openaiLoop((openaiClient ??= new OpenAI({ apiKey: config.openaiApiKey, baseURL: config.openaiBaseUrl, maxRetries: 1, timeout: 12000 })), sess, userText);
    let timer: NodeJS.Timeout | undefined;
    const budget = new Promise<LoopResult>((resolve) => {
      timer = setTimeout(() => resolve({ reason: 'llm_timeout' }), config.supportLlmBudgetMs);
    });
    loop.catch(() => {}); // if the budget wins, a late rejection must not crash the process
    const r = await Promise.race([loop, budget]).finally(() => clearTimeout(timer));

    if ('reason' in r) reason = r.reason;
    else if (!r.text || !sess.lastOrderId || !sess.grounded.has(sess.lastOrderId)) reason = 'ungrounded_answer';
    else {
      // Re-read the truth now (not the model's copy) and check the answer against it.
      const s = await call(user, sess.trace, 'get_order_status', { order_id: sess.lastOrderId });
      const contradiction = contradictsStatus(r.text, s.status);
      if (contradiction) reason = `contradiction: ${contradiction}`;
      else {
        const delay = (await call(user, sess.trace, 'classify_delay', { order_id: sess.lastOrderId })) as DelayReport;
        return {
          answer: r.text, order_id: sess.lastOrderId, status: s.status, intent, delay,
          source: 'llm', model: `${provider.name}/${sess.model ?? provider.model}`,
          tools_used: sess.trace.map((t) => t.name), tool_calls: sess.trace,
        };
      }
    }
  } catch (err) {
    // Network / auth / rate limit: degrade to the planner, never to an invented answer.
    const status = (err as { status?: number }).status;
    reason = status ? `api_error_${status}` : 'api_error';
    console.error(`support LLM (${provider.name}) failed, using planner:`, status ?? '', (err as Error).message);
  }
  // Fall back to the user's own order (orderId) or the last order the model looked up *successfully*.
  const fallbackOrder = orderId ?? (sess.lastOrderId && sess.grounded.has(sess.lastOrderId) ? sess.lastOrderId : undefined);
  return rulesAnswer(user, question, fallbackOrder, reason);
}

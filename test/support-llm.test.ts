import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// Scripted fake of the Claude API: each test pushes the responses the "model" will give.
const script: any[] = [];
const seenRequests: any[] = [];
vi.mock('@anthropic-ai/sdk', () => {
  class APIError extends Error { status = 500; }
  class Anthropic {
    static APIError = APIError;
    beta = {
      messages: {
        create: async (req: any) => {
          seenRequests.push(structuredClone(req));
          const next = script.shift();
          if (typeof next === 'function') return next(req);
          return next;
        },
      },
    };
  }
  return { default: Anthropic };
});

const { config } = await import('../src/config.js');
const { actors, auth, readyOrder, setup, teardown } = await import('./helpers.js');

let app: FastifyInstance;
let a: any;
let orderId: string;

beforeAll(async () => {
  config.anthropicApiKey = 'test-key';
  app = await setup();
  a = await actors(app, 1);
  orderId = await readyOrder(app, a);
});
afterAll(() => teardown(app));

const ask = (question: string) =>
  app.inject({ method: 'POST', url: '/api/support/ask', headers: auth(a.customers[0].token), payload: { question, order_id: orderId } });

describe('support assistant (LLM path)', () => {
  it('runs the tool loop and returns a grounded answer with the DB status', async () => {
    script.push(
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'get_order_status', input: { order_id: orderId } }] },
      (req: any) => {
        // The tool result the model sees must contain the real status.
        const result = req.messages.at(-1).content[0];
        expect(result.type).toBe('tool_result');
        expect(JSON.parse(result.content).status).toBe('READY');
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Your food is ready and a rider is being assigned.' }] };
      },
    );
    const r = await ask('where is my order?');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ source: 'llm', status: 'READY', order_id: orderId, tools_used: ['get_order_status'] });
    expect(seenRequests[0].model).toBe(config.supportModel);
  });

  it('falls back to the rules engine when the model answers without calling a tool', async () => {
    script.push({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Your order was delivered 5 minutes ago!' }] });
    const r = await ask('where is my order?');
    expect(r.json().source).toBe('rules');
    expect(r.json().status).toBe('READY');
    expect(r.json().answer).not.toMatch(/delivered/i);
  });

  it('a tool asked about someone else\'s order returns an error to the model, not data', async () => {
    const other = await actors(app, 0, 1, 1);
    const foreign = await readyOrder(app, { ...a, customers: other.customers, restaurants: other.restaurants });
    script.push(
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't9', name: 'get_order_status', input: { order_id: foreign } }] },
      (req: any) => {
        const result = req.messages.at(-1).content[0];
        expect(result.is_error).toBe(true);
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'I could not find that order.' }] };
      },
    );
    const r = await ask('where is order ' + foreign);
    expect(r.json().source).toBe('rules'); // ungrounded for the asked order -> deterministic answer about the user's own order
    expect(r.json().order_id).toBe(orderId);
  });

  it('API failure degrades to the rules engine', async () => {
    script.push(() => {
      throw new Error('network down');
    });
    const r = await ask('why is it late?');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ source: 'rules', intent: 'late', status: 'READY' });
  });
});

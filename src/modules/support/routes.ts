import type { FastifyInstance } from 'fastify';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { ask } from './agent.js';
import { m } from '../../lib/metrics.js';

export async function supportRoutes(app: FastifyInstance) {
  app.post<{ Body: { question: string; order_id?: string } }>(
    '/api/support/ask',
    {
      preHandler: requireRole('customer', 'admin'),
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: {
        tags: ['support'],
        summary: 'AI support: "where is my order?" / "why is it late?"',
        description:
          'Answers from real order data through tool calls (get_order_status, get_rider_location, get_order_timeline, classify_delay, list_my_orders). ' +
          '`status` in the response is read from the database, never generated. `source` is "llm" (Gemini/Claude) or "rules" (deterministic fallback when no API key / API error / ungrounded answer).',
        security: bearerSecurity,
        body: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string', minLength: 1, maxLength: 1000 },
            order_id: { type: 'string', format: 'uuid' },
          },
        },
      },
    },
    async (req) => {
      const answer = await ask(req.user!, req.body.question, req.body.order_id);
      m.support({ source: answer.source });
      return answer;
    },
  );
}

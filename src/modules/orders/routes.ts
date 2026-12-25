import type { FastifyInstance } from 'fastify';
import { bearerSecurity, requireRole } from '../../lib/auth.js';
import { latLngSchema, uuidParam } from '../schemas.js';
import { STATUSES, type OrderStatus } from './stateMachine.js';
import {
  createOrder, etaFor, getOrderForUser, listOrdersForUser, serializeOrder, timeline, transition,
  type CreateOrderInput,
} from './service.js';

const itemSchema = {
  type: 'object',
  properties: {
    name: { type: 'string', maxLength: 200 },
    item_id: { type: ['string', 'number'] },
    price: { type: 'number', minimum: 0, maximum: 100000 },
    unit_price: { type: 'number', minimum: 0, maximum: 100000 },
    quantity: { type: 'integer', minimum: 1, maximum: 100 },
    qty: { type: 'integer', minimum: 1, maximum: 100 },
  },
} as const;

export async function orderRoutes(app: FastifyInstance) {
  app.post<{ Body: CreateOrderInput; Headers: { 'idempotency-key': string } }>(
    '/api/orders',
    {
      preHandler: requireRole('customer'),
      schema: {
        tags: ['orders'],
        summary: 'Place an order (idempotent per Idempotency-Key)',
        description:
          'Creates an order in PLACED with payment_status PENDING. Retrying with the same Idempotency-Key and body returns the same order (200, header Idempotent-Replayed: true). Same key with a different body returns 422.',
        security: bearerSecurity,
        headers: {
          type: 'object',
          required: ['idempotency-key'],
          properties: { 'idempotency-key': { type: 'string', minLength: 1, maxLength: 255 } },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          properties: {
            restaurant_id: { type: 'string', format: 'uuid' },
            items: { type: 'array', minItems: 1, maxItems: 50, items: itemSchema },
            total: { type: 'number', exclusiveMinimum: 0 },
            delivery_location: latLngSchema,
            dropoff: latLngSchema,
            delivery: latLngSchema,
          },
        },
      },
    },
    async (req, reply) => {
      const { order, created } = await createOrder(req.user!, req.body, req.headers['idempotency-key']);
      const body = serializeOrder(order, await etaFor(order));
      if (!created) return reply.status(200).header('Idempotent-Replayed', 'true').send(body);
      return reply.status(201).send(body);
    },
  );

  app.get<{ Querystring: { status?: string; limit?: number } }>(
    '/api/orders',
    {
      preHandler: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'List my orders (customer: placed, restaurant: received, rider: assigned, admin: all)',
        security: bearerSecurity,
        querystring: {
          type: 'object',
          properties: { status: { type: 'string', enum: [...STATUSES] }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
        },
      },
    },
    async (req) => {
      const rows = await listOrdersForUser(req.user!, req.query.status, req.query.limit);
      return { orders: rows.map((r) => serializeOrder(r)) };
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/orders/:id',
    { preHandler: requireRole(), schema: { tags: ['orders'], summary: 'Get an order with live ETA', security: bearerSecurity, params: uuidParam('id') } },
    async (req) => {
      const order = await getOrderForUser(req.user!, req.params.id);
      return serializeOrder(order, await etaFor(order));
    },
  );

  app.post<{ Params: { id: string }; Body: { status: OrderStatus; reason?: string } }>(
    '/api/orders/:id/status',
    {
      preHandler: requireRole(),
      schema: {
        tags: ['orders'],
        summary: 'Move an order through the state machine',
        description:
          'PLACED→ACCEPTED (restaurant, needs payment) → READY (restaurant, triggers dispatch) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). ' +
          'CANCELLED: customer from PLACED/ACCEPTED; restaurant or admin from PLACED/ACCEPTED/READY; never after pickup. Illegal moves return 409 ILLEGAL_TRANSITION.',
        security: bearerSecurity,
        params: uuidParam('id'),
        body: {
          type: 'object',
          required: ['status'],
          properties: { status: { type: 'string', enum: [...STATUSES] }, reason: { type: 'string', maxLength: 500 } },
        },
      },
    },
    async (req) => {
      const { order, eta } = await transition(req.user!, req.params.id, req.body.status, req.body.reason);
      return serializeOrder(order, eta);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/orders/:id/timeline',
    { preHandler: requireRole(), schema: { tags: ['orders'], summary: 'Audit trail of an order', security: bearerSecurity, params: uuidParam('id') } },
    async (req) => {
      await getOrderForUser(req.user!, req.params.id);
      return { events: await timeline(req.params.id) };
    },
  );
}

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { forbidden, unauthorized } from './errors.js';

export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';
export interface AuthUser {
  id: string;
  role: Role;
}

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

export function signToken(user: AuthUser): string {
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    subject: user.id,
    expiresIn: config.jwtTtl as jwt.SignOptions['expiresIn'],
  });
}

export function verifyToken(token: string): AuthUser {
  try {
    const p = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    if (!p.sub || !p.role) throw new Error('bad payload');
    return { id: p.sub, role: p.role as Role };
  } catch {
    throw unauthorized('Invalid or expired token');
  }
}

/** Reads "Authorization: Bearer <jwt>" or, for EventSource clients that cannot set headers, ?token=. */
export function tokenFrom(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith('Bearer ')) return h.slice(7);
  const q = (req.query as Record<string, unknown> | undefined)?.token;
  return typeof q === 'string' ? q : null;
}

/** preHandler factory: requireRole() = any logged-in user, requireRole('admin') = admins only. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const token = tokenFrom(req);
    if (!token) throw unauthorized();
    const user = verifyToken(token);
    if (roles.length && !roles.includes(user.role)) throw forbidden(`Requires role: ${roles.join(' or ')}`);
    req.user = user;
  };
}

/** A user may act on /riders/:id only as that rider (or as admin). */
export function assertSelfOrAdmin(user: AuthUser, id: string) {
  if (user.role !== 'admin' && user.id !== id) throw forbidden('You can only act on your own account');
}

// scrypt is in node core: no native bcrypt build on the deploy box.
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

export function checkPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return expected.length === candidate.length && crypto.timingSafeEqual(candidate, expected);
}

export const bearerSecurity = [{ bearerAuth: [] }];

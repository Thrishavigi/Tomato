import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * Turn a request into a Server-Sent Events stream. Returns `send` and `onClose`.
 * Used by order tracking (/api/orders/:id/track) and the rider offer stream (/api/riders/:id/stream).
 */
export function openSse(req: FastifyRequest, reply: FastifyReply) {
  reply.hijack(); // we own the socket from here; Fastify will not send a body
  const res = reply.raw;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // disable proxy buffering (Render/nginx)
    'Access-Control-Allow-Origin': '*',
  });
  res.write('retry: 3000\n\n');

  let seq = 0;
  const cleanups: Array<() => void> = [];
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 15000);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    cleanups.forEach((fn) => fn());
    if (!res.writableEnded) res.end();
  };
  req.raw.on('close', close);

  return {
    send(event: string, data: unknown) {
      if (!closed) res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    onClose(fn: () => void) {
      cleanups.push(fn);
    },
    close,
  };
}

declare module 'cloudflare:node' {
  import type { IncomingMessage, ServerResponse } from 'node:http';

  export type NodeHttpRequestHandler = (
    req: IncomingMessage,
    res: ServerResponse,
  ) => void;

  export interface WorkerFetchHandler<E = Record<string, unknown>> {
    fetch(
      request: Request,
      env: E,
      ctx: {
        waitUntil(promise: Promise<unknown>): void;
        passThroughOnException(): void;
      },
    ): Promise<Response>;
  }

  export function httpServerHandler<E = Record<string, unknown>>(
    target: { port: number } | NodeHttpRequestHandler | unknown,
  ): WorkerFetchHandler<E>;
}

declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
}

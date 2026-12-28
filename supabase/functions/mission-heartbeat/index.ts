const edgeRuntime = (globalThis as unknown as {
  Deno: { serve: (handler: () => Response | Promise<Response>) => void };
}).Deno;

edgeRuntime.serve(() => new Response(
  JSON.stringify({
    success: false,
    error: {
      code: "MISSION_HEARTBEAT_ENDPOINT_RETIRED",
      message: "The legacy public countdown endpoint has been retired. ORM availability heartbeat processing is database-scheduled and operator responses use authenticated, operator-scoped RPCs."
    }
  }),
  {
    status: 410,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store"
    }
  }
));

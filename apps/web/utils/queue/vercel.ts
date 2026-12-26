export function isVercelQueueDispatchEnabled() {
  return process.env.VERCEL === "1";
}

// handleCallback does not authenticate the request: it runs the handler on
// whatever body arrives. Only Vercel delivers to these routes, so anywhere
// else they would be an unauthenticated way to run internal jobs.
export function vercelQueueRoute(
  queueHandler: (request: Request) => Promise<Response>,
) {
  return async (request: Request) => {
    if (!isVercelQueueDispatchEnabled()) {
      return new Response("Not found", { status: 404 });
    }
    return queueHandler(request);
  };
}

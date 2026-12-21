// Every path except /robots.txt (public/_routes.json) goes to the grubstake-relayer Worker, which runs the relayer
// container that serves both the page and the API. This is the public edge, so the visitor's address is written
// here: X-Forwarded-For becomes exactly CF-Connecting-IP (whatever the client sent in X-Forwarded-For, X-Real-IP
// or Forwarded is dropped), and the relayer, started with TRUST_PROXY=1, counts its per-visitor limits on it.
const DROP = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'true-client-ip'];

export const onRequest = ({ request, env }) => {
  const headers = new Headers(request.headers);
  for (const h of DROP) headers.delete(h);
  const ip = request.headers.get('cf-connecting-ip');
  if (ip) headers.set('x-forwarded-for', ip);
  return env.RELAYER.fetch(new Request(request, { headers }));
};

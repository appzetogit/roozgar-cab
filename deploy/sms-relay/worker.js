// Cloudflare Worker: relays OTP SMS requests from the Roozgar Cab server to SMS India Hub, for when the server cannot reach
// the gateway directly. Turn on with SMS_INDIA_HUB_API_URL=https://<worker>.<subdomain>.workers.dev/vendorsms/pushsms.aspx
const ALLOWED_IPS = ['145.223.21.188', '2a02:4780:12:ca1e::1']; // the server's IPv4 and IPv6: it may use either
const PATH = '/vendorsms/pushsms.aspx';

export default {
  async fetch(request) {
    if (!ALLOWED_IPS.includes(request.headers.get('cf-connecting-ip'))) return new Response('Forbidden', { status: 403 });
    const { pathname, search } = new URL(request.url);
    if (pathname !== PATH) return new Response('Not Found', { status: 404 });
    if (!['GET', 'POST'].includes(request.method)) return new Response('Method Not Allowed', { status: 405 });

    const headers = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.8' };
    const type = request.headers.get('content-type');
    if (type) headers['Content-Type'] = type;
    return fetch(`https://cloud.smsindiahub.in${PATH}${search}`, {
      method: request.method,
      headers,
      body: request.method === 'POST' ? await request.text() : undefined,
    });
  },
};

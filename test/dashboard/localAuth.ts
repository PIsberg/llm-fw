// The per-user local token a loopback caller presents to the dashboard (#976),
// for tests that are about something else. Pass LOCAL as createDashboardServer's
// last argument and send LOCAL_AUTH with each request.
export const LOCAL_TOKEN = 'feed'.repeat(12)
export const LOCAL = { localToken: LOCAL_TOKEN }
export const LOCAL_AUTH = { Authorization: `Bearer ${LOCAL_TOKEN}` }

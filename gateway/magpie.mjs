// Optional, explicitly invoked adapter for an independently configured local Magpie.
// Resolve sessions only from this agent's ledger. Never return a raw ledger row or session ID.
import { localJson, publicRoute, validName } from './status.mjs';

export async function readMagpieRoutes({ port, agent, token }) {
  if (!validName(agent) || typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)) {
    throw new Error('Specify a Magpie agent and its local token');
  }
  const hello = await localJson(port, '/api/hello');
  if (hello?.name !== 'magpie') throw new Error('Expected a local Magpie server');
  const headers = { Authorization: 'Bearer ' + token };
  const path = '/v1/magpie/usage/requests?via=through&agent=' + encodeURIComponent(agent);
  const ledger = await localJson(port, path + '&period=today&limit=24', headers, 5000);
  if (!Array.isArray(ledger?.rows)) throw new Error('Invalid Magpie ledger');
  const seen = new Set();
  const rows = ledger.rows.filter((row) => {
    if (
      row?.agent !== agent ||
      row.client ||
      row.source ||
      row.computer ||
      row.handed_on ||
      (row.origin && row.origin !== 'gateway') ||
      !Number.isSafeInteger(row.route_id) ||
      row.route_id <= 0 ||
      typeof row.session !== 'string' ||
      !/^[A-Za-z0-9_./:-]{1,128}$/.test(row.session) ||
      seen.has(row.session)
    )
      return false;
    seen.add(row.session);
    return true;
  });
  const routes = await Promise.allSettled(
    rows.slice(0, 12).map(async (row) => {
      const path = '/v1/magpie/route?session=' + encodeURIComponent(row.session);
      const { route } = await localJson(port, path, headers);
      if (route?.done !== true || route.id !== row.route_id || !Array.isArray(route.tries)) return null;
      return publicRoute({
        id: String(route.id),
        model: route.asked || route.model,
        at: route.time,
        ms: route.ms,
        status: route.status,
        attempts: route.tries
          .slice(0, 8)
          .filter(Boolean)
          .map((t) => ({
            provider: t.model,
            status: t.status,
            ms: t.ms,
          })),
      });
    }),
  );
  return routes.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
}

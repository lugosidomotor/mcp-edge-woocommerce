#!/usr/bin/env node
/**
 * Validates a store config and prints the wrangler.toml blocks it needs: the routes, and for a catalog copy
 * (sources feed / store-api) the cron trigger and the D1 binding.
 *
 *   node scripts/routes.mjs [--config store.config.mjs] [--zone example.com]
 *
 * Paste the printed blocks into wrangler.toml. Bind the Worker to these routes only: it never needs to
 * see storefront, cart, checkout or admin traffic. Each pattern ends with "*" so that URLs with a query
 * string (?utm_source=…) still reach the Worker.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { routePatterns } from '../src/worker.mjs';
import { normalizeConfig, syncCron } from '../src/config.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const file = resolve(option('--config', 'store.config.mjs'));
let config;
try {
  config = (await import(pathToFileURL(file).href)).default;
} catch (error) {
  console.error(`Cannot load ${file}: ${error.message}\nCopy store.config.example.mjs to store.config.mjs first.`);
  process.exit(1);
}

let cfg;
try {
  cfg = normalizeConfig(config);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const host = new URL(cfg.siteUrl).hostname;
const zone = option('--zone', host.split('.').slice(-2).join('.'));
const patterns = routePatterns(config, host);
const expires = cfg.securityTxt ? Date.parse(cfg.securityTxt.expires) : null;

console.log(`# ${cfg.brand} – ${patterns.length} routes on ${host} (zone ${zone})`);
for (const pattern of patterns) {
  console.log(`\n[[routes]]\npattern = "${pattern}"\nzone_name = "${zone}"`);
}
const { mirror, source } = cfg.catalog;
if (mirror.enabled) {
  const name = `${cfg.server.name}-catalog`;
  console.log(`\n# Catalog copy (source "${source}"): sync every ${mirror.syncMinutes} minutes.`);
  console.log(`[triggers]\ncrons = ["${syncCron(mirror.syncMinutes)}"]`);
  console.log(`\n# Create the database once: npx wrangler d1 create ${name} --location weur  (pick the location nearest your shop)`);
  console.log(`[[d1_databases]]\nbinding = "${mirror.binding}"\ndatabase_name = "${name}"\ndatabase_id = "<the id printed by wrangler d1 create>"`);
  if (cfg.semantic.enabled) {
    console.log(`\n# Search by meaning. Create the index once: npx wrangler vectorize create ${cfg.server.name}-vectors --dimensions=1024 --metric=cosine`);
    console.log(`[ai]\nbinding = "${cfg.semantic.aiBinding}"\n\n[[vectorize]]\nbinding = "${cfg.semantic.indexBinding}"\nindex_name = "${cfg.server.name}-vectors"`);
  }
  console.log('\n# Secrets: npx wrangler secret put SYNC_KEY (optional, WAF skip header) · npx wrangler secret put ADMIN_KEY (POST /mcp/sync, GET /mcp/status)');
}
if (expires !== null && expires - Date.now() < 30 * 86400e3) {
  console.warn(`\nWarning: securityTxt.expires (${cfg.securityTxt.expires}) is less than 30 days away – move it forward.`);
}

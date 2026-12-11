// AFTERMARKET Long Tail public research Worker (profile 'public'; see
// worker.mjs). A separate script, D1 database and rate-limit namespace from
// staging; no Cloudflare Access binding; never deployed without founder
// authorization.
import {longtailWorker} from './worker.mjs';
export default longtailWorker({profile:'public'});

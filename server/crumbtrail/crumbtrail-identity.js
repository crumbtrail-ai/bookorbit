'use strict';
// JavaScript because it runs inside the app's own runtime: a thin piece with no logic beyond docs/specs/app-piece-contract.md.
//
// Says in each answer who was signed in, so that a recorded request can be replayed as the same person on a private copy.
// Works in Express, NestJS (app.use) and Fastify (app.addHook('onRequest', ...)). Before the app's sign-in:
//     const { database, identity } = require('./crumbtrail-identity');
//     database((sql) => pool.query(sql));       // after listen() of crumbtrail-tracing.js, in each process
//     app.use(identity({ find: (id) => users.byId(id), passport }));
//
// For whoever checks this file: running as someone else needs both of these, see isCopy().
//   1. The app's environment holds CRUMBTRAIL_REPLAY_KEY, 32 characters or more, and the request sends the same key.
//   2. The app's database holds the mark that Crumbtrail writes into a private copy when it makes one: a digest of that key.
//      Crumbtrail never writes to a live database, so a key set there by mistake opens nothing.
// Never set the key where real people use the app all the same: the log says so when it is set.
const { createHash, timingSafeEqual } = require('node:crypto');

const digest = (text) => createHash('sha256').update(text, 'utf8').digest();
const key = () => ((process.env.CRUMBTRAIL_REPLAY_KEY || '').length < 32 ? '' : process.env.CRUMBTRAIL_REPLAY_KEY);
if (process.env.CRUMBTRAIL_REPLAY_KEY) {
  console.error('CRITICAL: CRUMBTRAIL_REPLAY_KEY is set. It belongs on a private copy only. Remove it if real people use this app.');
}

let ask = null;
let copy = false;

/** Runs once, and changes nothing: whether the database of this app takes a marker at all. See crumbtrail-tracing.js. */
const PROBE = "select pg_logical_emit_message(false, 'crumbtrail:probe', '') where not pg_is_in_recovery()";

/** Tells how to ask the app's own database: a function that runs one statement and gives its rows, or { rows }. */
function database(query) {
  ask = query;
  probe();
}

let [probed, probing] = [0, null];
/** Asked at the start, and again at most once a minute while it fails. Nothing waits for it but a job. */
function probe() {
  if (!ask || Date.now() - probed < 60_000) return probing;
  probed = Date.now();
  probing = (async () => {
    try {
      await ask(PROBE);
      probed = Infinity;
    } catch {
      // Then nothing is marked, and the app does not notice.
    }
  })();
  return probing;
}

/** Whether this app runs on a private copy: it has a key, and its database the mark of that key. Without a key it is not asked. */
async function isCopy() {
  if (copy || !key() || !ask) return copy;
  try {
    const said = await ask('select key_digest from crumbtrail_scan.copy_mark');
    copy = (said.rows || said).some((row) => row.key_digest === digest(key()).toString('hex'));
  } catch {
    // No such table: not a copy.
  }
  return copy;
}

const ID = Symbol('crumbtrail id');
const RUNS_AS = Symbol('crumbtrail user');

/** The id of a request, once identity() has seen it: the recorder's, or on a private copy a replay's. */
const idOf = (req) => (req.raw || req)[ID] || null;

/** Whether this request runs as another user, on a private copy only. An app that checks form tokens skips that check for it:
 *  the recorded token belongs to a session that is not here. */
const runsAs = (req) => Boolean((req.raw || req)[RUNS_AS]);

/** Has `tell` add its headers when the answer's head is written, and not before: who is signed in is known only then. */
function beforeHead(res, tell) {
  const { writeHead } = res;
  res.writeHead = function (...head) {
    res.writeHead = writeHead;
    try {
      if (!res.headersSent) tell(res);
    } catch {
      // The answer goes out without it.
    }
    return writeHead.apply(this, head);
  };
}

/**
 * find:     gives the app's user for an id, as its sign-in does. Only asked on a private copy.
 * passport: the app's passport. Its checks then find that user, on a private copy, for the one request that asks for it.
 * signIn:   for an app without passport: (req, user) => makes `user` the one who is signed in, for this request only.
 * user:     the id of who is signed in, as the app stores it.
 */
function identity({ find, passport, signIn, user = (req) => req.user && req.user.id }) {
  if (passport && key()) runAsThrough(passport);
  return function crumbtrailIdentity(req, res, next) {
    const raw = req.raw || req;
    // The recorder puts its id after any that a caller sent. Whatever has another form is no id.
    const id = String(raw.headers['x-crumbtrail-request'] || '').split(',').pop().trim();
    const accept = () => {
      raw[ID] = id;
      beforeHead(res.raw || res, (answer) => {
        const who = user(req);
        // Only a request that came through the recorder is told, and the recorder takes it off again.
        if (who !== undefined && who !== null && String(who).length <= 128) answer.setHeader('X-Crumbtrail-User', String(who));
      });
    };
    if (/^[0-9a-f]{1,16}\.[0-9]{1,20}$/.test(id)) accept();
    if (!/^s\.[0-9]{1,18}$/.test(id) || !key()) return next();
    const run = async () => {
      if (!(await isCopy())) return;
      accept();
      const as = raw.headers['x-crumbtrail-run-as'];
      if (!as || !timingSafeEqual(digest(key()), digest(String(raw.headers['x-crumbtrail-replay-key'] || '')))) return;
      const found = await find(as);
      if (!found) return;
      raw[RUNS_AS] = found;
      if (signIn) await signIn(req, found);
    };
    run().catch(() => {}).then(() => next());
  };
}

/** On a private copy: passport's check of a request that runs as a user finds that user. Every other request is checked as ever. */
function runAsThrough(passport) {
  const { authenticate } = passport;
  passport.authenticate = function (name, options, callback) {
    const check = authenticate.apply(this, arguments);
    const told = typeof options === 'function' ? options : callback;
    return function (req, res, next) {
      const found = req[RUNS_AS];
      if (!found) return check(req, res, next);
      if (told) return told(null, found, {});
      req.user = found;
      next();
    };
  };
}

module.exports = { database, identity, isCopy, runsAs, idOf, beforeHead, probe, PROBE };

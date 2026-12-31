'use strict';
// JavaScript because it runs inside the app's own runtime: a thin piece with no logic beyond docs/specs/app-piece-contract.md.
//
// Writes the id of each request beside what it saves in Postgres, into the database's own change log, so that the rows a
// request changed are known for certain. A job carries the id of the request that queued it; a timer names itself.
//     const { listen, tracing, job, task } = require('./crumbtrail-tracing');
//     listen({ pg: require('pg'), queues: [require('bullmq')] });   // once in each process: the app's, and its workers'
//     app.use(tracing());                                          // right after identity()
//     setInterval(task('remove-old', removeOld), 60_000);          // each timer, with a name of its own
// For whatever runs on the `pg` driver (Knex, TypeORM, Sequelize, Prisma's pg adapter), and Bull, BullMQ or pg-boss.
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
const { beforeHead, idOf, isCopy, probe, PROBE } = require('./crumbtrail-identity');

/** What is under way: { id, queued }. Each request, job and timer has its own, however many run at once. */
const underWay = new AsyncLocalStorage();
const marker = () => underWay.getStore()?.id || null;
const replayed = (id) => id.startsWith('s.');
/** Told by crumbtrail-files-ran.js, which only the spare app of a scan loads. */
const ran = () => globalThis[Symbol.for('crumbtrail.filesRan')];

function tracing() {
  return function crumbtrailTracing(req, res, next) {
    const id = idOf(req);
    if (!id) return underWay.run(null, next);
    probe();
    const here = { id, queued: [] };
    beforeHead(res.raw || res, (answer) => {
      // The recorder is told how many; a replay is told which.
      const { queued } = here;
      if (queued.length) answer.setHeader('X-Crumbtrail-Queued', replayed(id) ? queued.join(',').replace(/[^ -~]/g, '?') : String(queued.length));
    });
    // What reads the request's body is called from the socket: it belongs to this request too.
    const raw = req.raw || req;
    const { emit } = raw;
    raw.emit = (...said) => underWay.run(here, () => emit.apply(raw, said));
    underWay.run(here, next);
  };
}

/** A statement may begin with comments, such as the name of what sends it. */
const starts = (words) => new RegExp(`^(?:\\s|/\\*[^]*?\\*/|--[^\\n]*\\n)*(?:${words})\\b`, 'i');
const OPENS = starts('begin|start\\s+transaction');
const CLOSES = starts('commit|end|abort|rollback(?!\\s+(?:work\\s+|transaction\\s+)?to\\b)');
/** Must stay the first statement of a transaction, or is about the whole of it. (What follows a savepoint may be taken back alone.) */
const SETS_UP = starts('set|show|rollback|begin|start|commit|end|abort');
const SAVES = starts('insert|update|delete|merge|with\\b[^]*\\b(?:insert|update|delete|merge)');
const MARK = "select pg_logical_emit_message(true, 'crumbtrail:request', $1) where not pg_is_in_recovery()";
// On a private copy new rows get the same numbers in every run. The setting ends with the transaction.
const MARK_COPY = "select pg_logical_emit_message(true, 'crumbtrail:request', $1), set_config('crumbtrail.request', $1, true) where not pg_is_in_recovery()";

/**
 * Has `query` take the marker along: sent just before it with no end of its own (no Sync), so that Postgres runs both in one
 * transaction, the one that is open or one for the two of them. It commits or fails exactly as it would alone, and there is
 * no further trip to the database.
 */
function carry(query, id) {
  const { submit } = query;
  query.submit = function (connection) {
    query.submit = submit;
    connection.parse({ text: replayed(id) ? MARK_COPY : MARK });
    connection.bind({ values: [id] });
    connection.execute({});
    const failed = submit.call(query, connection);
    // The answers to the marker come first, and are not the app's.
    const { name, handleDataRow, handleCommandComplete } = query;
    query.name = undefined;
    query.handleDataRow = () => {};
    query.handleCommandComplete = () => Object.assign(query, { name, handleDataRow, handleCommandComplete });
    return failed;
  };
  return query;
}

const STATE = Symbol('crumbtrail transaction');
/** The databases that have taken the probe. A marker that a server refused would take the app's own save with it, so one that
 *  was not asked, such as another product that speaks the same protocol, never gets any. */
const takes = new Set();
const place = ({ host, port, database, user }) => [host, port, database, user].join();

function markSaves({ Client, Pool, Query }) {
  const { query } = Client.prototype;
  /** Sends a query as the driver does: it calls back where it is told whom, and else gives a promise. */
  const give = (client, sent, worked = () => {}) => {
    const run = (done) => {
      sent.callback = (failed, said) => {
        if (!failed) worked();
        done(failed, said);
      };
      query.call(client, sent);
    };
    const { callback } = sent;
    if (callback) return run(callback);
    return new Promise((resolve, reject) => run((failed, said) => (failed ? reject(failed) : resolve(said))));
  };
  Client.prototype.query = function (config, values, callback) {
    const text = typeof config === 'string' ? config : config?.text ?? config?.cursor?.text;
    let state = this[STATE];
    if (!state) {
      state = this[STATE] = { open: false, server: false, marked: false };
      this.connection?.prependListener?.('readyForQuery', (said) => (state.server = said?.status === 'T' || said?.status === 'E'));
    }
    // With nothing on its way the server's own word counts; else what was sent last.
    if (this.readyForQuery === true) state.open = state.server;
    if (typeof text !== 'string') return query.apply(this, arguments);
    if (OPENS.test(text)) Object.assign(state, { open: true, marked: false });
    else if (CLOSES.test(text)) state.open = false;
    if (text === PROBE) return give(this, new Query(config, values, callback), () => takes.add(place(this)));
    const id = takes.has(place(this)) ? marker() : null;
    if (!id || (state.open ? state.marked || SETS_UP.test(text) : !SAVES.test(text))) return query.apply(this, arguments);
    // Several statements in one text, outside a transaction, cannot take it along: they are sent as they are.
    if (!state.open && /;\s*\S/.test(text)) return query.apply(this, arguments);
    state.marked = state.open;
    if (typeof config.submit === 'function') return query.call(this, carry(config, id), values, callback);
    const sent = carry(new Query(config, values, callback), id);
    // The form of the protocol in which nothing is committed before both have run.
    if (!state.open) sent.requiresPreparation = () => true;
    return give(this, sent);
  };
  // A pool calls back whoever waited for a connection from the request that gave it back.
  const { connect } = Pool.prototype;
  Pool.prototype.connect = function (callback) {
    return connect.call(this, typeof callback === 'function' ? AsyncResource.bind(callback) : callback);
  };
}

/** What a job takes along: the id of the request that queued it, also when a job queued it. One that repeats belongs to none. */
function takeAlong(name, options) {
  const here = underWay.getStore();
  if (!here?.id || options?.repeat) return options;
  here.queued?.push(String(name));
  return { ...options, crumbtrail: here.id.replace(/\.j$/, '') };
}

const CARRIED = /^([0-9a-f]{1,16}\.[0-9]{1,20}|s\.[0-9]{1,18}|t[0-9a-f]{1,16}-[0-9]+\.[^\r\n]{1,200})$/;

/**
 * The function of a job, which then runs under the id the job carries. Bull and BullMQ functions are wrapped by listen();
 * one that is named by its file (a "sandboxed" one) is wrapped there: module.exports = job(async (job) => ...).
 */
function job(work) {
  return async function crumbtrailJob(one, ...more) {
    const by = String(one?.opts?.crumbtrail || '');
    const id = CARRIED.test(by) && (!replayed(by) || (await isCopy())) ? by : null;
    if (id) await probe();
    if (id) ran()?.begins(id);
    try {
      return await underWay.run({ id: id && `${id}.j` }, () => work.call(this, one, ...more));
    } finally {
      if (id) ran()?.ends(id);
    }
  };
}

function markJobs({ prototype: Queue }) {
  const { add, addBulk, process: works } = Queue;
  // (name, data, options), or in Bull also (data, options).
  Queue.add = function (...one) {
    const at = typeof one[0] === 'string' ? 2 : 1;
    if (at === 2 || one.length) one[at] = takeAlong(at === 2 ? one[0] : this.name, one[at]);
    return add.apply(this, one);
  };
  Queue.addBulk = function (all) {
    return addBulk.call(this, all.map((one) => ({ ...one, opts: takeAlong(one.name || this.name, one.opts) })));
  };
  if (works) {
    Queue.process = function (...how) {
      if (listen.onlyQueues) return Promise.resolve();
      return works.apply(this, how.map((one) => (typeof one === 'function' ? job(one) : one)));
    };
  }
}

/** pg-boss keeps no options of ours with a job: the id travels in its data, and is taken out before the app sees it. */
function markBoss({ prototype: Boss }) {
  const { send, work } = Boss;
  const along = (name, data, options) => {
    const { crumbtrail } = takeAlong(name, options) || {};
    return crumbtrail && (data === undefined || data === null || (typeof data === 'object' && !Array.isArray(data))) ? { ...data, crumbtrail } : data;
  };
  Boss.send = function (name, data, options) {
    if (typeof name === 'object') return send.call(this, { ...name, data: along(name.name, name.data, name.options) });
    return send.call(this, name, along(name, data, options), options);
  };
  Boss.work = function (name, ...how) {
    const handler = how.pop();
    return work.call(this, name, ...how, (jobs) => {
      const ids = new Set(jobs.map((one) => one.data?.crumbtrail));
      jobs.forEach((one) => one.data && delete one.data.crumbtrail);
      // Several at once may be of several requests: then none is named.
      const by = ids.size === 1 ? [...ids][0] : undefined;
      return job(() => handler(jobs))({ opts: { crumbtrail: by } });
    });
  };
}

/** pg: the app's `pg`. queues: its `bull`, `bullmq` or `pg-boss`. */
function listen({ pg, queues = [] }) {
  if (listen.done) return;
  listen.done = true;
  if (pg) markSaves(pg);
  for (const kind of queues) {
    const Boss = kind.PgBoss || (kind.prototype?.work && kind);
    if (Boss) markBoss(Boss);
    else markJobs(kind.Queue || kind);
    const Worker = kind.Worker?.prototype;
    if (Worker?.callProcessJob) {
      const { callProcessJob } = Worker;
      Worker.callProcessJob = function (...one) {
        return job((...same) => callProcessJob.apply(this, same))(...one);
      };
    }
  }
}

const tasks = new Map();

/**
 * A timer that nobody's request started: what it saves names it. It must return its promise. What it is called with is never
 * written: " ..." says that there was something. On a private copy the app's own clock does not start it: the scan does, by name.
 */
function task(name, work) {
  const run = (...given) => {
    const id = `t${Math.floor(Date.now() / 1000).toString(16)}-${process.pid}.${name}${given.length ? ' ...' : ''}`;
    return underWay.run({ id }, () => work(...given));
  };
  tasks.set(name, run);
  return (...given) => (process.env.CRUMBTRAIL_REPLAY_KEY ? isCopy().then((yes) => (yes ? undefined : run(...given))) : run(...given));
}

module.exports = { listen, tracing, job, task, tasks };

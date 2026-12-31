'use strict';
// JavaScript because it runs inside the app's own runtime: it writes down which files that runtime ran for one replayed
// request; what that means is decided by the scan.
//
// For the spare app of a scan only, never where real people use the app: it has the runtime count every call. No change to the
// app's code: start the spare app with
//     NODE_OPTIONS=--require=/path/to/crumbtrail-files-ran.js
//     CRUMBTRAIL_FILES_RAN_DIR=/a/folder/the/app/can/write
//
// Node loads a file once for the whole process, so "loaded" says nothing of one request. A request is given:
//   - each file of the app a function of which ran while it was answered. With several at once, each gets what ran for any.
//   - each file whose work was done when it was loaded, since every request stands on it: see standing().
const dir = process.env.CRUMBTRAIL_FILES_RAN_DIR;
if (dir && require('node:worker_threads').isMainThread) {
  const { createHash } = require('node:crypto');
  const fs = require('node:fs');
  const http = require('node:http');
  const path = require('node:path');
  const { fileURLToPath } = require('node:url');
  const session = new (require('node:inspector').Session)();
  session.connect();
  session.post('Profiler.enable');
  session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: false });

  const underWay = new Set();
  /** Every file seen so far, and whether each request stands on it. */
  const seen = new Map();
  let last = null;

  /** The function of a class, or of a table of functions: it does its work when it is called, and is then seen. */
  const works = (one) => typeof one === 'function' && (!/^class\b/.test(Function.prototype.toString.call(one)) || Object.getOwnPropertyNames(one.prototype).length > 1);

  /**
   * Whether the file did its work when it was loaded: it gives others anything but functions and classes that have some
   * (settings, routes, a connection), it has parts marked by decorators, or a function of it was called by then. Class
   * constructors and the helpers a compiler writes are not counted: what they make works through the file's own functions.
   */
  function standing(file, called, exported) {
    if (called.some((name) => !/^([A-Z_]|get$)/.test(name))) return true;
    const given = typeof exported === 'function' ? [exported, ...Object.values(exported)] : Object.values(exported || {});
    if (!given.length || !given.every(works)) return true;
    const classes = given.filter((one) => /^class\b/.test(String(one))).length;
    return (fs.readFileSync(file, 'utf8').match(/decorate\w*\)?\(\[/g) || []).length > classes;
  }

  /** What ran since the last time it was asked, given to every request under way. */
  function take() {
    session.post('Profiler.takePreciseCoverage', (failed, said) => {
      if (failed) return;
      const now = [];
      for (const { url, functions } of said.result) {
        if (!url.startsWith('file://') || url.includes('/node_modules/')) continue;
        const called = functions.filter((one) => one.ranges[0].count > 0);
        if (!called.length) continue;
        const file = fileURLToPath(url);
        if (file === __filename) continue;
        now.push(file);
        if (seen.has(file)) continue;
        // The first one is the file itself, while it is loaded.
        const names = called.slice(1).map((one) => one.functionName);
        seen.set(file, true);
        const cached = require.cache[file];
        if (cached) seen.set(file, standing(file, names, cached.exports));
        else import(url).then((exported) => seen.set(file, standing(file, names, { ...exported })), () => {});
      }
      // What ran for nobody (after an answer was sent) goes to the last one.
      const whose = underWay.size ? underWay : last ? [last] : [];
      for (const one of whose) now.forEach((file) => one.files.add(file));
      if (!underWay.size && last && now.length) write(last);
    });
  }

  const sources = new Map();
  /** The files a built file was made from, where it says so. */
  function madeFrom(file) {
    if (!sources.has(file)) {
      let from = [];
      try {
        const map = path.resolve(path.dirname(file), /\/\/# sourceMappingURL=(\S+)\s*$/.exec(fs.readFileSync(file, 'utf8'))[1]);
        const said = JSON.parse(fs.readFileSync(map, 'utf8'));
        from = said.sources.map((one) => path.resolve(path.dirname(map), said.sourceRoot || '', one));
      } catch {
        // It is its own source.
      }
      sources.set(file, [file, ...from]);
    }
    return sources.get(file);
  }

  function write({ id, files }) {
    if (!id) return;
    const all = new Set(files);
    seen.forEach((stands, file) => stands && all.add(file));
    const text = [...new Set([...all].flatMap(madeFrom))].sort().map((file) => `${file}\n`).join('');
    const set = createHash('md5').update(text).digest('hex');
    try {
      if (!fs.existsSync(path.join(dir, `${set}.set`))) {
        const part = path.join(dir, `${set}.${process.pid}.part`);
        fs.writeFileSync(part, text);
        fs.renameSync(part, path.join(dir, `${set}.set`));
      }
      fs.appendFileSync(path.join(dir, 'ran.log'), `${id} ${set}\n`);
    } catch {
      // The request then counts as one nobody knows of, and is replayed.
    }
  }

  function begins(id) {
    take();
    const one = { id, files: new Set() };
    underWay.add(one);
    return function ends() {
      if (!underWay.has(one)) return;
      take();
      underWay.delete(one);
      last = one;
      write(one);
    };
  }

  // For jobs: crumbtrail-tracing.js knows which request each is of.
  const jobs = new Map();
  globalThis[Symbol.for('crumbtrail.filesRan')] = {
    begins: (id) => jobs.set(id, [...(jobs.get(id) || []), begins(id)]),
    ends: (id) => (jobs.get(id) || []).shift()?.(),
  };

  const { emit } = http.Server.prototype;
  http.Server.prototype.emit = function (event, req, res) {
    if (event === 'request') {
      const id = String(req.headers['x-crumbtrail-request'] || '').split(',').pop().trim();
      // One without an id is told to nobody, but what it ran is not another's.
      res.once('close', begins(/^(s\.[0-9]{1,18}|[0-9a-f]{1,16}\.[0-9]{1,20})$/.test(id) ? id : null));
    }
    return emit.apply(this, arguments);
  };
}

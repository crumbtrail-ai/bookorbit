'use strict';
// JavaScript because it starts the app's own modules. What a scan runs beside the requests, on a private copy only:
//     node crumbtrail-run.js jobs ./queues.js        ends when the queues that this module exports are empty. What the module
//                                                    starts to work on them does so meanwhile.
//     node crumbtrail-run.js wait ./queues.js        the same, for an app that works on them itself: here nobody does.
//     node crumbtrail-run.js task ./timers.js NAME   runs one task() of that module, once.
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { isCopy } = require('./crumbtrail-identity');
const { listen, tasks } = require('./crumbtrail-tracing');

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** How many jobs of a queue wait or are worked on. One that is to run later is not waited for. */
async function left(queue) {
  if (queue.getJobCounts) {
    const { waiting = 0, wait: held = 0, active = 0, prioritized = 0 } = await queue.getJobCounts();
    return waiting + held + active + prioritized;
  }
  const all = await queue.getQueues();
  const each = await Promise.all(all.map(({ name }) => queue.getQueueStats(name)));
  return each.reduce((sum, { queuedCount = 0, deferredCount = 0, activeCount = 0 }) => sum + queuedCount - deferredCount + activeCount, 0);
}

async function main([what, file, name]) {
  if (what === 'wait') listen.onlyQueues = true;
  const loaded = await import(pathToFileURL(path.resolve(file)));
  if (!listen.done) throw new Error(`${file} does not load the file in which this app calls listen()`);
  // A key alone opens nothing: what a live app has queued must not be worked on from here.
  if (!(await isCopy())) throw new Error(`This runs only on a private copy made by Crumbtrail. The database that ${file} gives to database() is none`);
  if (what === 'task') {
    if (!tasks.has(name)) throw new Error(`${file} has no task named ${name}`);
    return tasks.get(name)();
  }
  const exported = [loaded, loaded.default].flatMap((from) => [from, ...Object.values(from || {})]);
  const queues = [...new Set(exported.filter((one) => one?.getJobCounts || one?.getQueueStats))];
  if (!['jobs', 'wait'].includes(what) || !queues.length) throw new Error(`${file} exports no queue`);
  for (;;) {
    const counts = await Promise.all(queues.map(left));
    if (!counts.some(Boolean)) return undefined;
    await wait(20);
  }
}

main(process.argv.slice(2)).then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

// Registry of scouts. A scout module exports `name` and `async scan({repo, repoCfg, deps})`.
import * as failingTests from "./failing-tests.mjs";
import * as ciFailures from "./ci-failures.mjs";
import * as deps from "./deps.mjs";
import * as coverageGaps from "./coverage-gaps.mjs";
import * as todoDebt from "./todo-debt.mjs";
import * as errorFeed from "./error-feed.mjs";
import * as ideas from "./ideas.mjs";
import * as featureParity from "./feature-parity.mjs";

/** @type {Record<string, {name:string, scan:Function}>} */
export const scouts = {
  [failingTests.name]: failingTests,
  [ciFailures.name]: ciFailures,
  [deps.name]: deps,
  [coverageGaps.name]: coverageGaps,
  [todoDebt.name]: todoDebt,
  [errorFeed.name]: errorFeed,
  [ideas.name]: ideas,
  [featureParity.name]: featureParity,
};

/**
 * Resolve scout names to modules. Unknown names are skipped with a warning,
 * duplicates are collapsed, order is kept.
 * @param {string[]} names
 * @param {{warn?:(msg:string)=>void, registry?:object}} [opts]
 * @returns {Array<{name:string, scan:Function}>}
 */
export function loadScouts(names, { warn = (m) => console.warn(m), registry = scouts } = {}) {
  const out = [];
  const seen = new Set();
  for (const n of Array.isArray(names) ? names : []) {
    if (typeof n !== "string" || seen.has(n)) continue;
    seen.add(n);
    const mod = Object.hasOwn(registry, n) ? registry[n] : null;
    if (!mod) {
      warn(`scouts: unknown scout "${String(n).slice(0, 60)}" skipped`);
      continue;
    }
    out.push(mod);
  }
  return out;
}

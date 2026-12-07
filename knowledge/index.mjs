// Single entry point for the daemon:
//   deps.knowledge = knowledge   (getContext, addLesson, listLessons, prune, captureLesson, generateWiki)
//   deps.reviewer  = reviewer    ({ reviewPr })
import { getContext, addLesson, listLessons, prune, loadGuardrails, buildTaskPrompt } from "./store.mjs";
import { captureLesson } from "./lessons.mjs";
import { generateWiki } from "./wiki.mjs";
import { reviewPr } from "./reviewer.mjs";

export { getContext, addLesson, listLessons, prune, captureLesson, generateWiki, reviewPr, loadGuardrails, buildTaskPrompt };

/** Object form for `deps.knowledge`. */
export const knowledge = { getContext, addLesson, listLessons, prune, captureLesson, generateWiki, loadGuardrails, buildTaskPrompt };

/** Object form for `deps.reviewer`. */
export const reviewer = { reviewPr };

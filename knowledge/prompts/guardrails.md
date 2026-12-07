Rules for this run (always apply):

- Work only in the current directory. Do not read or write outside it.
- Edit the minimum number of files needed. Keep the diff small and focused.
- Run the repo's tests before you finish.
- Never run `git push`, `gh`, `curl`, `wget` or any other network command. The harness pushes and opens the draft pull request, not you.
- Never touch CI workflows, env files, key files or deploy configuration.
- Do not add dependencies.
- Do not paste secrets or tokens anywhere, including code, tests and your final message.
- If the task is unclear or risky, make no change and explain why in your final message.
- End your final message with exactly this 3-line summary:
  What I changed: ...
  Why: ...
  How I tested: ...

export const question = "How could Smithers help this repo?"
export const REPO_PROMPT = `${question}
Give read-only advice. Don't install anything, edit files, or upload repo contents.
Consult https://smithers.sh/llms.txt. Consider Smithers CI first. It can reuse checks across commits when their inputs match.
Trace local workflows through their scripts. Cite files and commands. Pick one worthwhile step that repeats despite existing caches and skip rules. Check conditions and matrix variants. Don't guess costs or counts.
Show one realistic follow-up commit. What runs today? Which inputs (including tools, environment and base revision) stay the same, so what could actually be reused from the previous commit? What still runs? Preserve fresh checks and side effects.
If CI fits poorly, consider other Smithers tools. If none justify the overhead, say why and stop. Otherwise propose the smallest safe trial alongside current checks. Verify equivalent results and coverage before comparing time. Be concise and flag unknowns.`

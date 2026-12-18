# Agent Instructions

## Project Skills

The skills for this project are not in this repository. The skills are in the private repository `eovidiu/project-skills`, in the folder `projects/eovidiu/webos-unifi-protect/skills`.

Do these steps before other work:

1. Check that `.agents/skills` exists and lists skills. If the check passes, read the skill that matches the task.
2. If `.agents/skills` is missing, find the local clone of `eovidiu/project-skills` and read `AGENTS.md` in that clone. That file describes the link.
3. Create the link from the root of this repository:
   `mkdir -p .agents && ln -s <project-skills>/projects/eovidiu/webos-unifi-protect/skills .agents/skills`
4. If the clone does not exist on this machine, tell the user and continue without the skills.

Git ignores the folder `.agents/`. Never commit a skill or the link to this repository. Create or change a skill through the link, and commit the change in `project-skills`.

## OpenSpec

The OpenSpec folder (specs and changes) is also in `project-skills`, in the folder `projects/eovidiu/webos-unifi-protect/openspec`. If `openspec` is missing in the root of this repository, create the link:
`ln -s <project-skills>/projects/eovidiu/webos-unifi-protect/openspec openspec`

Git ignores the link `openspec`. Commit specs and changes in `project-skills`.

## Build

`scripts/build.sh` checks the source and packages the application. `scripts/build.sh --install` also installs and launches the application on the TV. The script reads the setup values from `.env`. The file `.env.example` lists the variables.

Keep setup values out of the source code: no console ID, no address, and no view name. The build fails when a file in git contains a private value from `.env`. TV model names are private too (`TV_MODEL`): describe TVs by webOS version in tracked files, code comments, commit messages, and PR text. CI cannot catch a model name, because it has no `TV_MODEL` value.

## Code and Tests

- Put logic that needs no page into `app/lib.js`, and add a test in `test/`. Run the tests with `node --test test/*.test.js test/*.test.mjs`. Node.js 22 in CI does not accept a folder.
- `scripts/tv.mjs` reads the state of the application on the TV and sends presses of the remote. Run the script without arguments for the usage.

## Phone sign-in

The TV sign-in form (`app/index.html`) and the phone form (`pairing-web/public/index.html`) must stay the same: the same tabs, fields, order, labels, placeholders, and "Show" buttons. A change to the sign-in fields in `app/index.html` must change `pairing-web/` in the same commit. The field limits are in `service/pairing.js` and `pairing-web/public/fields.js`; `test/pairing.test.mjs` checks that both apply the same rules.

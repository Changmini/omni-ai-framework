---
name: diagram
description: Keeps private/index.html, the user's accumulating visual reference, as one HTML page per topic with past editions in private/history/. Use whenever something is easier to grasp as a picture than as prose (a flow across several files or steps, branching rules, state changes, before and after a change, comparisons, dates and deadlines, worked number examples), when the user asks for a picture, diagram, table, chart, a 3D view, or 「그림」, 「다이어그램」, 「표로」, 「한눈에」, 「이해가 안 돼」, at the start of work on a topic (check the page and its past editions first), after changing code a section depicts, and when work moves to an unrelated topic. Draws picture first, with everyday shapes and plain words, so anyone new to the field, even a child, can follow it.
---

# Diagram (private/index.html)

## What the file is

- `private/index.html` is the **current edition** of the user's visual reference, open in a browser or the tool's HTML preview. An edition is a set of sections about one concept, reached from the contents at the top.
- When work moves to an unrelated concept, the current edition moves to `private/history/` and a new one replaces it. The new edition's header lists past editions.
- What prose forces the reader to redraw in their head (flows across files, branching conditions, state changes, before and after) is drawn here once and reused in later sessions.
- So **never overwrite carelessly.** Within an edition, add a section or change only that section; a new edition keeps the old one whole in `history/`.
- `private/` stays out of version control. If it is not ignored, add it to `.git/info/exclude`. Do not commit or publish it.

## Drawings anyone can follow

Draw for someone who has never seen the field. A colleague who does not code, or a child, should be able to look at the drawing alone and say who does what, where it goes, and how it ends. That is what lets the next session and the user reuse it without explaining it again.

- **Picture first, words as labels.** The drawing is the section's body. Words are a label on each shape (two or three words), one short line, and the summary line at the top. When a paragraph wants to be written, first look for a way to turn it into shapes, arrows, color and position.
- **Everyday words, compared to scenes close to the work.** Use the words someone who has lived through the task would use, not jargon. Pick comparisons from everyday scenes near the field: a checkout counter and a receipt for orders and payment, a parcel for a deployment, a line of people for a queue, a shelf within reach for a cache, a key for permissions. A comparison from far away (a network explained as cooking) brings the wrong ideas along and confuses.
- **A term once, after the everyday word.** A term the reader must learn goes in parentheses the first time only, as in "order drawer (database)". File and function names and line numbers go in the evidence list, not the drawing.
- **One story per drawing.** A drawing answers one question; two stories make two drawings.

## When to use it

**The user asks**: a picture, diagram, table, chart, preview, "I don't get it", "explain the workflow".

**Draw without being asked** when an answer hits one of these, alongside the prose answer:
- A flow crosses **three or more** files, screens, or servers (screen → API → service → table).
- **Two or more branching conditions** combine.
- A judgment needs **before → after** side by side (goal definition, plan, result of a fix).
- **Three or more things are compared** on the same fields.
- **Dates, deadlines, or order** are the point.
- A rule only shows with **real numbers** (discounts, fees).

**Do not draw** answers of a line or two, what a list reads well as, or when the user wants prose only.

**At the start of work** on a topic, check the contents (`toc`) and past editions (`history <word>`). If a section on the same topic exists, read it before researching again, and run "Is it stale?" below first.

**After changing code**: if a changed file is in a section's evidence, update the section. A drawing that disagrees with the code is worse than none.

## Keep it light

The drawing is the center, but drawing must not outgrow the work. A section needs a few key files as evidence; no screenshots, screen checks, or extra test scripts. One `check` is the whole verification.

## Same edition or a new one?

Before drawing a new topic, look at the current edition with `toc`.

- **Add to the current edition** when the feature, screen, ticket, or task is the same, the evidence files overlap, or a reader of this edition would read on (a follow-up, a sub-part, the result of a fix, the next step).
- **Start a new edition** for an **unrelated concept** that shares no feature, evidence file, or task with any section. Example: from an order payment flow to a notification settings screen.
- When unsure: would someone opening this edition ask "why is this here?" Then it is a new edition.

`edition <slug> "<title>"` moves the current edition to `private/history/<timestamp>-<slug>.html` (with a backup first), lays down a new skeleton, and syncs the past-editions list. Then add the first section with `template`.

- Files in `history/` are records: never edit them. When an old topic returns, find it with `history <word>`, run "Is it stale?", and carry the section into the current edition (or a new one) and update it there.
- `private/.index-backup/` holds automatic backups (newest 15) against mistakes; `history/` holds editions (never deleted). They are different.

## Order of work

Tool: `python3 <this skill's folder>/scripts/notes.py <command>`, run from the project root. `--file <path>` works on another file; its backups and editions sit next to it. The skeleton is `assets/skeleton.html`.

1. `toc`: the current edition and its sections. Update a section on the same topic instead of adding one. For an unrelated concept, start with `edition`.
2. `backup`: once before editing.
3. Gather evidence: open the files and confirm `file:line`. Never draw from memory or the conversation. Mark facts and guesses apart.
4. For a new section, `template <id> "<title>"` prints a contents line and a section frame. Put the contents line first under `<!-- toc:start -->` and the section first under `<!-- sections:start -->` (newest on top). For an updated section, move it to the top and refresh `data-updated`, `data-basis`, and its meta line.
5. Change **only that section and its contents line**. Never rewrite the whole file: other sections get changed or lost by accident.
6. `check`: structure, unclosed tags, contents match, past-edition links, outside resources, values that must not be there, and which sections were added, changed, or removed since the last backup (`check --against <file>` compares with another file). Expect no problems and only the changes you meant.

## Section shape

```html
<section id="user-create-flow" data-updated="2026-11-20" data-basis="a1b2c3d" data-status="current">
  <h2>Creating a user — the request's path and where it is stored</h2>
  <p class="meta">Updated 2026-11-20 · basis a1b2c3d (+ uncommitted changes) · current</p>
  <p class="verdict">One line: the question this drawing answers, and the answer</p>
  … drawing …
  <h3>Evidence</h3>
  <ul class="files"><li><span class="mono">src/api/users.py:12</span> — rejects an empty name</li></ul>
</section>
```

- `id` is lowercase-hyphenated and stays the same for the same topic. Status is `current`, `stale` (not re-checked), or `removed` (a deleted feature, kept as a record); the contents pill matches it (`pill st-current`, `pill st-stale`, `pill st-removed`).
- Group inside a section with `<div class="block">`; never nest sections.
- Parts (usage in the comment at the top of the skeleton's `<style>`): everyday shapes `.ico` (see "Choosing shapes" below), `.story` (a picture story: shape, name and one line, joined by →), `.lane` (vertical flow, "who" on the left, boxes `.node`, joins `.down`), `.flow` (short horizontal flow, joins `.arrow`), `.branch` (two branches, conditions `.if`), `.two` (side by side, before and after), `table` (wrap wide ones in `.scroll`), `pre` (request and response shapes), `.pill`, `.verdict`, `.note-fact` / `.note-guess`. Use inline SVG for anything else; for what a flat drawing cannot show, such as a layout in space, see "When 3D helps" below.
- Color carries meaning only: green `.ok` normal or stored, orange `.warn` caution or guess, red `.bad` blocked, red dashed `.none` missing, blue `.ext` outside system. The skeleton handles light and dark.
- Load no outside scripts, fonts, or images: the page must render offline.
- Words follow "Drawings anyone can follow" above, in the user's language. No circled numbers or internal codes.

## Choosing shapes

Pick, from things the reader has seen in daily life, the one that **does the same job** as the concept, so that someone new can guess the role from the shape alone.

34 everyday shapes are in `assets/shapes.svg`, and every new edition starts with them (run `shapes` to add them to an older one). Use one as `<svg class="ico" viewBox="0 0 48 48"><use href="#s-db"/></svg>`; color by meaning with `ok`, `warn`, `bad`, `ext`; `big` makes it larger.

| For | Shape | Seen in daily life as |
| --- | --- | --- |
| a person, user, customer | `s-person`, `s-people` | a person |
| things waiting their turn (a queue) | `s-queue` | a line of people |
| where requests are handled (server, service) | `s-shop` | a counter serving customers |
| another company, an outside service | `s-cloud`, `s-building` | outside our building |
| a screen, an app | `s-screen` | a phone in hand |
| work that runs by itself | `s-gear` | a turning gear |
| where things are kept (database, file storage) | `s-db`, `s-cabinet` | a drum, a chest of drawers |
| kept close to grab quickly (cache) | `s-shelf` | a shelf within reach |
| a bundle passed around (data, package) | `s-box` | a box |
| a request, record, document | `s-paper` | a sheet of paper |
| a notice, message | `s-mail`, `s-bell` | a letter, a bell |
| money, payment | `s-coin` | a coin |
| sending out, deploying | `s-truck` | a delivery truck |
| deleting | `s-trash` | a bin |
| locks, permissions, sign-in | `s-lock`, `s-key`, `s-door` | a padlock, key, door |
| a choice (condition) | `s-sign` | a signpost at a fork |
| a state (on, waiting, stopped) | `s-light` | a traffic light |
| done, refused | `s-check`, `s-cross` | ✓, ✕ |
| time, deadlines | `s-clock`, `s-calendar` | a clock, a calendar |
| repeating | `s-loop` | arrows going round |
| comparing | `s-scale` | a balance |
| filtering | `s-funnel` | a funnel |
| searching | `s-search` | a magnifier |
| layers, stacking | `s-layers` | stacked plates |
| parent and child (hierarchy) | `s-tree` | a branching tree |
| connections | `s-link` | joined dots |

- One shape keeps one meaning across the page; a shape that changes meaning makes the reader learn it again.
- When no shape fits, draw the everyday object that does the job as inline SVG (48×48, stroke 2.5, `currentColor`).
- Give meaning to **position and size** too: left to right is order, things placed close are used together, size or height is amount, a shape inside a box is contained in it.
- Match the drawing's form to the concept:
  - steps in order: a picture story (`.story`); with more than five steps, or when who does each step matters, a vertical flow (`.lane`) with shapes beside the boxes
  - a choice: a signpost and two branches (`.branch`)
  - time and deadlines: a calendar and clock on a horizontal timeline
  - comparing amounts: bar heights or counts of stacked boxes (SVG); shares as a divided circle
  - parent and child, containment: a tree, boxes inside boxes
  - layers, stacking, a layout seen from above: boxes drawn at an angle (SVG); when the real space or shape must be turned around, "When 3D helps" below
  - before and after: the same drawing twice side by side (`.two`), colored only where it changed

## When 3D helps (Blender)

Light depth needs only SVG: layers, stacks and layouts seen from above are boxes drawn at an angle (a diamond top and two sides). Use Blender when the space or shape must look real. Draw in 3D only what a flat drawing makes confusing: a layout in real space (server room, shop floor, warehouse, devices), how parts fit together, the shape of 3D data or a model, or values compared by height. Keep flows, branches and before/after comparisons flat; flat parts read faster.

1. Check for Blender: `blender --version`, else `python3 -c "import bpy"`. If neither is there, do not install it: tell the user and draw an inline SVG (boxes seen at an angle) instead. Installing is the user's decision.
2. Describe the scene in `private/3d/<section id>.json`. The format is at the top of `scripts/scene3d.py`: boxes, cylinders, cones, spheres, floors, arrows and labels with position and size, views (`views`), and frames for a turn (`turn`). Colors carry the page's meanings (`ok`, `warn`, `bad`, `ext`, `none`, `plain`, `floor`).
3. Render from the project root:
   ```bash
   blender -b --factory-startup --python <this skill's folder>/scripts/scene3d.py -- --spec private/3d/<id>.json --out private/3d/<id>
   ```
   With only the `bpy` module: `python3 <this skill's folder>/scripts/scene3d.py --spec private/3d/<id>.json --out private/3d/<id>`. The default renderer is Cycles on the CPU (no GPU needed, seconds per image); with a GPU, `"engine": "workbench"` in the scene is faster.
4. Paste the HTML the script prints at the end where the section's drawing goes: one image per view and, with `turn`, a slider that turns the scene.
5. `check` also confirms the images exist. When the scene changes, edit the JSON and render again.

- Images collect in `private/3d/`. Past editions point at them, so keep them when starting a new edition (`edition` rewrites the past edition's paths to `../3d/`). An image is about 300 KB; 6 to 12 frames are enough for `turn`.
- Labels in non-Latin scripts need a font that has them (common system fonts are looked up, or `"font": "<path>"` in the scene); without one the label is skipped, so name things in the section's text too.
- For scenes the shapes above cannot make, write a bpy script in `private/3d/<id>.py`, keeping the same file names (`<id>-<view>.png`) and a transparent background.
- `"glb": true` also writes `private/3d/<id>.glb`, for opening in other 3D tools (the page does not use it).

## Is it stale?

Before relying on a section, check whether its evidence changed after its basis commit:

```bash
git log --oneline <data-basis>..HEAD -- <evidence files>; git status --short -- <evidence files>
```

- Both empty: use it as is.
- Otherwise open the changes and update the section. If you cannot now, set `data-status="stale"` and its pill to stale.
- For a deleted feature, keep the section as `removed` with the date and reason in its summary line. Delete it only after asking the user (`check --allow-remove`).

## In the answer

- The prose answer stands alone; the user should not need the file for the conclusion. Include a short text sketch of the flow.
- End with one line: `Drawing: private/index.html → "<section title>" (added / updated / unchanged / new edition — past edition history/<file>)`.
- Do not write the same thing at length twice: the answer has the conclusion and key flow, the file the full drawing and evidence.

## Never put in

- Real names, account names, contact details, emails, keys, tokens, connection details, account numbers, real company or customer data. Use made-up or public values.
- Personal tasks unrelated to the work.
- Review each "value that must not be there" warning from `check`: remove it, or confirm the value is harmless.

## First use

- With no file, `init [<slug> "<title>"]` creates the skeleton.
- An old single-page file without contents or section markers counts as a past edition: move it with `edition` and start a new one.
- If `check` warns that the past-editions list is missing, copy that part of `assets/skeleton.html` (`<details class="toc history">`) below the contents and run `history --sync`.

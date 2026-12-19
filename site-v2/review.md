# hyperneo.ai, second version: review

## The idea

One line comes in from the left, meets Neo, and fans out to the agents on your machine; one decision comes back to you, and the paths close on a single check. Each caption is one short sentence that appears only while the motion it names is on screen, so the page tells the whole product in five lines and one drawing.

## What changed from the first version

- **Mark:** HyperNeo's own mark 06, in its small-size form 06S, recoloured to black and white at the brand owner's request. `mark.svg` is `favicon-06s.svg` from the brand guide, with exactly two changes: the tile goes from `#07110C` to `#0A0A0A` and the bars from `#53E59A` to white. The geometry is unchanged, and the canvas draws the same three rectangles. (A newly drawn mark tried earlier in this version was dropped at the brand owner's request.)
- **Palette:** black, white and greys only. The one exception is the GitHub logo, which is itself black.
- **Text:** the first screen has one sentence at a time, and the rest of the page has two headings, two commands, four facts and a footer. Captions are tied to the drawing's steps, so a line never stands without its motion.
- **Harness logos:** only GitHub's is shown; see Licences.

## Pass 1: first look, desktop and phone

Found:

- the scripts drew before the canvas had a layout, so every load threw `Cannot read properties of undefined`;
- the first frame was a single line in an empty page;
- clicking a step froze it at its first frame, so the approval card never appeared;
- the step-4 caption ran into the agent column;
- Claude Code and Cursor both showed the same letter "C" in place of a logo;
- on phone, the return paths were drawn over the agent nodes (including the GitHub logo), the agent names were missing, and the demo canvas clipped them;
- in the demo, the todo cards shrank inside the list and lost their last line.

Changed:

- the scene lays itself out when it is created;
- the agents show faintly from the first frame while the ask is typed along the incoming line;
- a step button now plays that step and holds at its end;
- the desktop drawing sits higher and the captions are smaller;
- nodes without a usable logo show a plain dot, with the name beside it;
- nodes are drawn above the paths, and names get a halo in the background colour;
- the phone demo is tall enough for the vertical layout and names its active agents;
- todo cards no longer shrink;
- the skip link is positioned so it cannot show up in screenshots.

## Pass 2: details at 3×

Checked: the header, the story card, the captions and step controls, the composer at rest and focused, the chips, every todo state (todo, doing, needs you, done), the approval buttons, the terminal and Copy/Copied, the facts and the footer.

Found: the progress bar ran under the card's rounded corner and looked heavier at the left. Changed: it is now inset 12 px from each side with rounded ends.

Every claim was traced to the repository again; see the table below.

## Pass 3: used like a visitor, plus performance, keyboard and reduced motion

The session ran several minutes:

- watching the story loop through all five steps;
- clicking steps out of order a dozen times;
- toggling Pause three times;
- twenty asks in a row: English, Chinese, emoji, a question, an HTML injection string and a 90-character line;
- resizing to 700 px and back mid-flow;
- Not now on every card, then approving them all.

Found: "Good night" got the hello reply, and "Add dark mode" was routed to research. Changed: good night, good morning and good evening get their own replies, and common UI and code words route to a coding agent.

Held up:

- no console errors, and no request leaves the page;
- the injection string stays text;
- held cards stay held until approved;
- finished rows beyond eight are trimmed;
- no sideways scroll at any width.

Script cost, measured over CDP in headless Chromium:

- about 4 ms per second while the story plays;
- about 10 ms per second with twenty asks in flight;
- nothing at all while both drawings are offscreen;
- JS heap about 3 MB.

Keyboard: Tab goes skip link, header, five step buttons, Pause, composer, Send, chips; `/` focuses the composer; a typed ask reaches done; after Approve, focus moves to the todo.

Reduced motion: the story does not autoplay, Pause is hidden, each step button jumps to that step's finished drawing, and the demo still completes without animation.

The helper `.claude/skills/verify/hyperneo-site-v2.mjs` runs all of this (journey: `.claude/skills/verify/journeys/hyperneo-site-v2.md`). Its last run passed 22 checks.

## Source of each claim

| Claim on the page | Source in this repository |
|---|---|
| Open source under Apache License 2.0; the name and mark are not covered | `LICENSE`, `README.md` (License) |
| Runs on your machine | `README.md` intro (a local daemon on `localhost:9283` runs agent tools in your workspace) |
| Your agents: Claude Code, Codex, GitHub Copilot, Cursor, Antigravity, HyperNeo sessions, desktop control | `docs/architecture/neo-driver-model.md`; `packages/daemon/src/lib/drivers/`; `CHANGELOG.md` 0.64–0.66 and 0.68.0 (Desktop control) |
| Neo turns what you say into todos | `docs/architecture/neo-simplify.md` ("The core") |
| A decision that is yours comes back to you; approve an action once | `CHANGELOG.md` 0.68.0, Desktop control (approval card; approving runs that action once) and the design sign-off |
| For code, done means merged | `docs/architecture/neo-simplify.md` ("The coding pack") |
| Your models: Claude, OpenRouter, Ollama | `README.md` (Authentication and the environment table) |
| Phone and desktop browsers | `CHANGELOG.md` 0.68.0, Setup and signing in (match code, QR code for phones) |
| Desktop apps for macOS, Windows, Linux | `README.md`; assets of release v0.69.0 on GitHub |
| `npm install -g hyperneo`, then `hyperneo` | `README.md` Quick start; `npm view hyperneo version` returned 0.69.0 on 2026-12-18 |
| Demo steps (branch, PR, CI, review, merged; report saved; Neo answers small talk itself) | `docs/architecture/neo-simplify.md`; `docs/architecture/neo-driver-model.md` |

Only what v0.69.0, the latest published release, ships is claimed. The page has no numbers, users, quotes or prices. The demo says it runs only in the page: no model is called, and nothing typed leaves the browser.

## Licences

- **Inter** (`fonts/InterVariable.woff2`): SIL Open Font License 1.1; the licence text ships beside it as `fonts/Inter-OFL.txt`.
- **HyperNeo mark** (`mark.svg`): the brand's small-size mark 06S (`docs/branding/hyperneo-visual-identity/assets/favicon-06s.svg`), recoloured only; all rights reserved under that directory's `ASSET-LICENSE.md`, and not covered by the Apache licence.
- **Code**: written for this site; it falls under the repository's Apache License 2.0.
- **No outside requests:** no third-party scripts, images, fonts, cookies or trackers.

### Harness logos and their basis

| Harness | Logo shown? | Basis |
|---|---|---|
| GitHub Copilot | Yes: GitHub's Invertocat, black, unmodified | GitHub's logo page (brand.github.com, "Logo") lists "Use a permitted GitHub logo to inform others that your project integrates with GitHub" and asks for it to be less prominent than your own mark. The file is `GitHub_Invertocat_Black.svg` from GitHub's official logo zip, kept black, unaltered and smaller than the HyperNeo mark. GitHub has no standalone Copilot logo since 2025, so the name reads "GitHub Copilot" beside it. |
| Claude Code | No, name only | Anthropic's trademark guidelines and the Claude Code legal page allow plain-text statements but need written permission for logos. |
| Codex | No, name only | OpenAI's brand page allows logos only as expressly authorised, and asks for words instead of logos to describe compatibility. |
| Cursor | No, name only | Cursor's brand page offers files but states no permission for third-party use. |
| Antigravity | No, name only | Google's brand terms require an approved request; the Antigravity press page states no other basis. |

The footer says the other names and logos belong to their owners and only name the tools HyperNeo works with.

## Still weak

- **Colour:** the brief asked the harness logos to add a little colour. Only GitHub's logo is cleared, and it is black, so the page has no colour at all. Colour arrives only if Anthropic, OpenAI, Cursor or Google grant logo use.
- **Real phones:** smoothness on a real phone is unmeasured; frame timing here comes from headless Chromium without a GPU.
- **Terminal font:** headless Chromium had no monospace font, so the terminal in the screenshots uses a fallback. Real macOS, Windows and Linux browsers have their own.
- **Safari:** not tested, because WebKit is not installed here. The page uses only canvas 2D, `roundRect` and standard CSS, but someone should open it in Safari once.

## Final screenshots

All in `~/HyperNeo/hyperneo-site-v2/`:

- first screen: `desktop-first.png` and `phone-first.png`;
- story mid-flow: `desktop-story-4.png` (the decision card) and `phone-story-5.png` (merged);
- the demo with an approval waiting: `desktop-play-card.png` and `phone-play-card.png`.

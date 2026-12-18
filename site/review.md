# hyperneo.ai — review

## The idea

The HyperNeo mark is a solid bar beside a split bar: one grounded line and one deliberate opening. The site builds the first screen from that: a field of thin lines that open where you point, tap or speak, with the mark drawn out of the field itself. Then you hand Neo something and watch it route the work to an agent, follow it to done, and stop for you only when a decision is yours.

## The three passes

Each pass ran in headless Chromium through `.claude/skills/verify/hyperneo-site.mjs` (journey: `.claude/skills/verify/journeys/hyperneo-site.md`), plus separate detail and interaction scripts, at 1440 × 900 and iPhone 13 size.

### 1. First look, desktop and phone

Found:

- A broken regular expression in the small-talk router threw on load, so no ask ever became a todo.
- The text veil sat under the line canvas because both used the same `z-index`; lines ran through the headline and intro on both sizes.
- On phone the mark overlapped the eyebrow, the eyebrow wrapped to an orphan word and the buttons fell below the fold.
- The routing map clipped "HyperNeo session" at the left edge, on desktop and phone.
- The composer placeholder looked like typed text, and an empty send submitted it.
- Example chips took a third of the phone screen before any todo appeared.

Changed: fixed the expression; moved the canvas below the veil; resized and moved the phone mark, shortened the phone eyebrow, tightened the phone hero; measured label widths to size the map ring, with labels above and below dots on narrow screens; new placeholder, and an empty send only focuses the field; chips scroll sideways on phone. Added a soft jade glow behind the mark.

### 2. Details, zoomed in

Found:

- The install heading said "Three lines" for two commands.
- "Done means merged" linked to the changelog while its claim comes from the design note.
- Changelog links opened at the top instead of the release they cite.
- "licence" and "license" were mixed.
- The install comment "# Node.js and npm" was vague.
- Two copied brand SVGs were never used.

Changed: "Two commands to Neo."; the source link goes to the coding pack section of the design note; changelog links go to the 0.68 and 0.69 headings; one spelling throughout; "# with npm"; removed the unused files. Focus rings, hover states, the needs-you card, done rows, the composer focus and the skip link were checked at 3× and kept.

### 3. Interaction, performance, keyboard, reduced motion

Used like a visitor for about four and a half minutes: pointer sweeps and taps across the hero, the microphone on and off with a fake device, twenty asks in a row (Chinese, emoji, 200 characters, an HTML injection string, questions, thanks), Not now on every card and then Approve, a resize mid-flow, and Copy.

Found:

- "Thanks!" got "Hi. What should I carry for you?"; a Chinese greeting got an English reply; "What is a good name for a cat?" and a lone emoji were sent off to write a report.

Changed: replies fit the message (thanks, good night, Chinese greetings, emoji), and short questions are answered by Neo without a worker.

Held up: no console errors, no requests leave the page, the injection string stays text, held cards stay held and finish after approval, finished rows beyond twelve are trimmed, the layout reflows mid-flow without sideways scroll, the microphone stops all tracks when turned off, and Copy puts both commands on the clipboard. Script cost measured over CDP: about 4 ms per second on the idle hero and 9 ms per second with twelve active todos, with no long tasks; the JS heap stayed near 10 MB. Keyboard: Tab reaches every control in order, `/` focuses the composer, a typed ask reaches done. Reduced motion: the field draws once and holds still, the map stops animating, and the stage still completes.

### After review

The review bot found that two clicks while the microphone prompt was open could start two streams, and Stop released only the last. A fake-device check reproduced one live track; clicks are now ignored while a request is pending, and the check passes. The verify helper now loads Playwright with `createRequire`, so the `NODE_PATH` the journey documents works. A second review noted the audio context was created after the permission wait, where WebKit can leave it suspended; it is now created in the click and resumed if suspended, and the helper checks that the meter moves while listening.

## Source of each claim

| Claim on the page | Source in this repository |
|---|---|
| Open source, Apache-2.0; the name and mark are not covered | `README.md` (License), `LICENSE` |
| Runs on your machine; daemon drives agents in your workspace and serves the web UI; local SQLite; loopback by default | `README.md` intro and CLI section |
| Hands work to Claude Code, Codex, Copilot, Cursor and Antigravity; drivers for HyperNeo sessions and Claude Desktop | `docs/architecture/neo-driver-model.md`; `packages/daemon/src/lib/drivers/`; `CHANGELOG.md` 0.64–0.66 (Cursor, Antigravity, Copilot drivers) |
| Every driver reports into the same work panel | `docs/architecture/neo-driver-model.md` ("The work panel never reads a backend directly") |
| One Neo session holds the conversation; todos end done, failed or blocked; state lives in the database so a restart loses nothing | `docs/architecture/neo-simplify.md` ("The core") |
| For code, done is every required PR merged; one of two is not done | `docs/architecture/neo-simplify.md` ("The coding pack") |
| A stalled PR comes back as a card | `CHANGELOG.md` 0.69.0, Cards and reminders |
| Sensitive desktop actions wait for an approval card showing window, target and text; approving runs that action once after checking nothing changed | `CHANGELOG.md` 0.68.0, Desktop control |
| Web voice shows live text, survives a dropped connection or reload | `CHANGELOG.md` 0.68.0, Voice, video and web |
| Spoken replies play on every listening device | `CHANGELOG.md` 0.69.0, Voice |
| A new browser asks to join with a match code; QR code in the web drawer for phones | `CHANGELOG.md` 0.68.0, Setup and signing in |
| Claude Code login, Anthropic key, OpenRouter, Ollama local and cloud; switch models mid-conversation | `README.md` Authentication and Features |
| `npm install -g hyperneo`, `hyperneo`, `http://localhost:9283`; picks up the Claude Code login | `README.md` Quick start; `npm view hyperneo version` returned 0.69.0 on 2026-12-18 |
| Desktop builds for macOS (Apple Silicon and Intel), Windows x64, Linux x64; Windows and Linux unsigned | `README.md`; assets of release v0.69.0 on GitHub |
| Simulation steps: brief with matching memories, PR, CI, review bot, sign-off for a design, desktop approval, report in the HyperNeo folder, Neo answering small talk itself | `CHANGELOG.md` 0.68.0 (worker briefs with memories, design sign-off), 0.69.0; `README.md` (`~/HyperNeo` user folder); `docs/architecture/neo-driver-model.md` (Neo answers small talk) |

Only what v0.69.0, the latest published release, ships is claimed. Nothing from the unreleased 0.70.0 entry is used. There are no numbers, users, quotes or prices on the page.

## Licences

- Site code (HTML, CSS, JS) and the verify helper: Apache-2.0, as the repository.
- Inter 4.1 variable font (`fonts/InterVariable.woff2`), from the official rsms/inter release: SIL Open Font License 1.1, text in `fonts/Inter-OFL.txt` and linked from the footer.
- HyperNeo mark (inline SVG and `assets/favicon-06s.svg`, copied from `docs/branding/hyperneo-visual-identity/`): all rights reserved by the rights holder; used here by the project for its own site, not licensed to others. The footer says so.
- Monospace text uses each visitor's system font; nothing is bundled.
- No images, scripts, fonts or analytics load from anywhere else.

## Microphone

The microphone starts only after a click on "Speak to the lines". Its level is read with a Web Audio analyser in the page and moves the lines along the mark's opening. Nothing is recorded, stored or sent, and stopping releases the device. The button and the note beside it say this.

## Still weak

- Frame rate was measured in headless Chromium without a GPU, so only script cost is meaningful. Smoothness on a real phone has not been seen.
- The microphone was exercised with Chromium's fake device only. A real voice in Safari and Chrome needs a human check.
- The monospace labels fall back to each system's font, so they look slightly different on macOS, Windows and Linux.
- The simulation routes by keywords. Unusual phrasing can land on a less fitting worker.
- The site is English only.
- The mark is all rights reserved. Moving the site to another repo needs the same notice.

## Final screenshots

Saved on the review machine under the home folder:

- `~/HyperNeo/hyperneo-site/desktop-first.png` — desktop, first screen
- `~/HyperNeo/hyperneo-site/phone-first.png` — phone, first screen
- `~/HyperNeo/hyperneo-site/desktop-stage-card.png` — desktop, main interaction with an approval card
- `~/HyperNeo/hyperneo-site/phone-stage-card.png` — phone, main interaction with an approval card
- `~/HyperNeo/hyperneo-site/desktop-stage-done.png`, `~/HyperNeo/hyperneo-site/phone-stage-done.png` — every ask done

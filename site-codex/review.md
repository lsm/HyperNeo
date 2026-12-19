# Many agents. One home.

A miniature office gives each agent session a desk. Visitors can try a decision at each desk, then find the lamp, cat and rocket to finish the scene.

## Three browser passes

1. The desktop feature row fell below the fold, and the touch version gave few clues about where to tap. Tightened vertical spacing, opened up the headline lettering and added a reveal button for undiscovered objects.
2. At double scale the setup dialog cut off the releases button in a short viewport. Compacted it, checked all three demo prompts and replies, reviewed both lighting states and added a sound privacy notice. Checked the install command, package listing and releases against the project links.
3. Three minutes of keyboard, pointer and emulated touch exploration exposed a focus jump on replay and hints that needed their own tap area. Fixed both and checked Escape, repeat taps, the six-item reset and reduced motion. A 150-frame sample during a full desktop run had no gaps above 50 ms. No page errors or external asset requests.

## What the page promises

- The [README introduction and features](../README.md#features) describe the local Claude Code harness, browser sessions, task approvals, switching models within a conversation and local SQLite history. The [chat UI](../packages/web/src/islands/ChatContainer.tsx) offers a files-only rewind.
- [Quick start](../README.md#quick-start) and [authentication](../README.md#authentication) cover the [npm package](https://www.npmjs.com/package/hyperneo), CLI, default port and provider setup. The desktop link points to [project releases](https://github.com/lsm/HyperNeo/releases).
- [The page script](desk.js) synthesizes optional effects with Web Audio. It never opens a microphone or sends audio. Desk dialogue is scripted. No model, command or approval runs.

## Rights and limits

The [repository licence](../LICENSE) is Apache-2.0. The page code and original SVGs use that licence. The two office images were generated for this page with OpenAI image generation and are included under the same terms to the extent rights apply. [DM Sans](dm-sans-OFL.txt) is SIL OFL 1.1, Latin variable subset from Fontsource 5.2.8. Monospace and emoji use installed fonts. No third-party logos or recorded sounds.

Checked in isolated Chrome from local files at widths from 320 to 1920 CSS pixels. Phone checks used emulation. Physical devices and other browser engines remain unverified. The scene is raster artwork and the two lighting states together load about a megabyte.

# UI polish for 0.9.2-beta.16

Visual and interaction changes to the desktop frontend and the download site.
Nothing here changes behaviour, API calls or the backend.

## Screenshots

`before/` is the app before any of this work. `polished/` is the app after the
first pass (tokens, components, accessibility). `after/` is the app after the
second pass, which removed decorative effects (see the last section).
Each main screen appears in dark and light at 1280×800. Workspace, chat,
Settings and Team & instructions also appear at 900 px wide (`-900`).

| Name | Screen |
| --- | --- |
| `workspace` | Chat with the Terminals panel |
| `chat` | Chat only |
| `new-chat` | Empty new chat |
| `changes` | Workspace → Changes (git diff) |
| `monitor` | Monitor view |
| `settings` | Settings → Providers (Ctrl+,) |
| `guide` | Guide (F1) |
| `team` | Team & instructions dialog |
| `palette` | Command palette (Ctrl+K) |
| `onboarding` | First-run setup |

`site/` has the download site's homepage (getorchestrator.tech) at 1280 px,
before and after, in dark and light. The old site was dark only, so its two
"before" shots are identical.

How the screenshots were made: a headless browser ran against a local backend
holding a copy of the app database. Every request that would change data was
blocked, which is why Settings shows a "Blocked during screenshot capture"
notice. Email addresses were replaced with `example.com` addresses.

## What was wrong

- **Font size.** The base stylesheet set unstyled buttons, labels and inputs to
  16 px. As a result "Open", "Cancel", "Ask without editing" and the dialog tabs
  were larger than the text around them. Separately, components used many
  hard-coded font sizes, some as small as 8 px.
- **Contrast.** Secondary text (zinc-500 on dark, zinc-400 on light) was about
  4.1:1 and 2.6:1, below WCAG AA (4.5:1).
- **Keyboard focus.** Inputs styled `outline-none` showed no focus indicator,
  and neither did sidebar search. The Stage and Revert buttons in Changes
  appeared on mouse hover only. Settings switches and onboarding API-key fields
  had no accessible name.
- **Narrow layouts.** In the narrow chat column the composer controls wrapped
  onto three lines and the keyboard hints broke mid-phrase. The model and
  account line under each answer wrapped onto two lines.
- **Inconsistency.** Selects, buttons, dialog headers and footers, badges and
  empty states each looked different depending on the screen.

## What changed

- **Tokens** (`frontend/src/styles/theme.css`):
  - Surface, border and text colours (`fg`, `fg-muted`, `fg-subtle`) for both
    themes. Every text colour is at least 4.6:1 on every surface.
  - One type scale: 11, 12, 13 and 14 px for UI text, plus heading sizes.
  - One set of corner radii and two shadows.
  - A focus ring shown on every interactive element when it has keyboard focus.
  - Form controls use the same font size as the text around them.
- **Shared components** (`frontend/src/app/components/ui/`):
  - `Button`
  - `NativeSelect` and `fieldClass`
  - `Badge` and `Kbd`
  - `Tooltip` and `Truncate`. `Truncate` shortens text with "…" and shows the
    full value on hover or keyboard focus.
  - Dialog header and footer, `TabRow`, `Segmented`, `EmptyState`, `Spinner`
- **Reduced motion.** When the system setting `prefers-reduced-motion` is on,
  animations and transitions are turned off. This covers CSS and the motion
  library (`MotionConfig reducedMotion="user"`).
- **Screens.** The following now use the shared components:
  - top bar, sidebar and workspace tabs;
  - composer, chat messages and run receipt;
  - task banners;
  - Team & instructions, Guide and command palette;
  - Settings navigation, rows and switches;
  - Changes panel;
  - onboarding.

  In Team & instructions the Limits tab was left untouched, so another
  session's change to that tab merges cleanly.
- **New chat.** An empty chat now shows four suggested first tasks as cards.
  Choosing one fills the message box. It does not send anything.
- **Composer layout.** The composer adapts to the width of its own column
  (container queries), not the window. It stays tidy in the narrow Workspace
  and Monitor layouts.

Feature names and keyboard shortcuts are unchanged.

## Second pass: removing the decorative look

Gradients, glow, glass blur, sparkle icons and pulsing decoration make an
interface look machine-made. None of them carried information, so they were
removed. The aim is neutral surfaces, one accent colour (the logo's violet),
flat layers with thin borders, and monospace only for paths, code, versions and
keys.

### Desktop app

| Removed | Where | Why |
| --- | --- | --- |
| Gradient text, gradient card and glowing logo | Settings → About | Decoration. The card is now a plain raised surface. |
| Gradient background, radial glow and glow filter | Orchestrator graph | They blurred the data. The graph now sits on a flat sunken surface. |
| Glass panels (`backdrop-blur` on semi-transparent fills) | Context files, Processes, graph details, voice panel | Hard to read over moving content. Replaced with solid surfaces. |
| Blur behind overlays | Dialogs, command palette, folder picker, mobile sidebar | The dim layer alone separates the layers. |
| Glow shadow and gradient bars | Voice dictation | Solid colours. The bars still move while recording, because that shows the microphone is live. |
| Sparkle icons | Context files, graph, terminal "Ask" button | They don't mean anything specific. Replaced with icons that do: a generated-file icon, info, activity, a chat bubble. |
| Indigo, fuchsia and purple classes | Seven components | One accent hue instead of three. |
| Grid background pattern and the lilac radial behind empty terminals | Global CSS | Unused or decorative. |
| Uppercase monospace labels (24) | Settings, sessions, artifacts, tools, quota and others | Read as template chrome. Now sentence case in the UI font. The font-size choices read "Small / Medium / Large" instead of "SM / MD / LG", and the status badges read "Configured / Needs setup". |

Pulses that remain all show a live state: running, streaming, busy chats,
installing, saving, syncing, and the recording waveform. Each one uses
`motion-safe:`, so it stops under reduced motion. Loading skeletons also keep
their pulse, because they mark real loading.

The accent colour the user picks in Settings is a preference and was not
changed.

### Download site

| Removed or changed | Why |
| --- | --- |
| Glowing 3D purple ring and its animated light trails | Generic "AI" art that says nothing about the product. The hero now shows the working routing example: one brief split into stages, each with a model. |
| Lilac second line of the headline | Colouring part of a headline is a template tell. The headline now states what the product does: "Run Claude Code, Codex and Antigravity on one project." |
| "01 / HOW IT WORKS"-style uppercase monospace labels | These sections are not a sequence, so numbering them was misleading. Plain headings with one sentence of context replace them. Numbers stay on the setup steps and the stages, which are sequences. |
| Purple gradient card, glowing dot, glow on CTA hover | Decoration. The card is a flat surface with a thin border, and the button is a solid accent. |
| −6.6% letter-spacing on headings | Cramped. Now −2.5% or less. |
| Dark-only colours | The site now follows the system's light or dark setting. |

A fixed type scale (13 / 15 / 16 / 18 / 22 / 30 / 44 px) and a small set of
tokens (background, surface, line, text, muted, accent) replace the one-off
values.

The local design demo (`downloader_page/src/app/demo`, opened at `/demo` in
development only) is not shipped to visitors, so it was left as it is. Most of
the site's gradient and sparkle matches are in that folder.

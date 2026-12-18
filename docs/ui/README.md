# UI polish for 0.9.2-beta.16

Visual and interaction changes to the desktop frontend. Nothing here changes
behaviour, API calls or the backend.

## Screenshots

`before/` is the app before these changes and `after/` is the app with them.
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

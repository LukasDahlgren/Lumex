# Lumex design guide

Lumex is a quiet, dark, cinema-focused desktop app. Movie artwork is the visual focus; the surrounding interface uses black, neutral grays, compact controls, and restrained status colors. Keep new screens consistent with this existing theme.

This guide is grounded in [renderer styles](app/src/renderer/styles.css) and [renderer markup](app/src/renderer/index.html). Reuse existing CSS variables and components before introducing new ones. The stylesheet remains the source of exact component dimensions and responsive breakpoints.

## Color and surfaces

| CSS token | Value | Use |
| --- | --- | --- |
| `--bg` | `#000000` | App canvas |
| `--surface` | `#0e0e0e` | Panels and controls |
| `--surface-2` | `#141414` | Raised surfaces |
| `--surface-hover` | `#1a1a1a` | Hover feedback |
| `--surface-active` | `#202020` | Active surfaces |
| `--text` | `#f3f3f3` | Primary text |
| `--text-2` | `#a8a8a8` | Secondary text |
| `--muted` | `#808080` | Supporting metadata |
| `--accent` / `--accent-hover` | `#ededed` / `#d4d4d4` | Primary actions |
| `--on-accent` | `#111111` | Text on primary actions |
| `--green` | `#34d399` | Success and healthy activity |
| `--yellow` | `#fbbf24` | Warnings and attention |
| `--red` | `#f87171` | Errors and destructive actions |

Borders are subtle white overlays: `--border` at 7.5% opacity, `--border-strong` at 14%, and `--divider` at 5.5%. Use `--accent-soft`, `--accent-border`, and `--accent-text` for neutral emphasis. Keep broad surfaces neutral; reserve saturated colors for meaningful status and media artwork. Avoid introducing colorful gradients or a new brand accent. Existing dark gradients support titlebar blending and artwork legibility.

## Typography and shape

- Use the existing system stack: `-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif`.
- Text subtitles use bundled Inter Regular for a clean, consistent appearance on macOS and Windows. Preserve subtitle size and brightness controls and authored ASS styling; bitmap subtitles retain their original lettering.
- Keep typography compact: most controls and body copy are around 12–13px, metadata around 11–12px, and section headings around 14–15px. The wordmark is 17px with weight 600 and slightly tight tracking. Larger dialog headings are used selectively.
- Establish hierarchy with size, weight, and the three text tones. Keep labels short and supporting explanations readable; allow long paths and messages to wrap where needed.
- Reuse `--radius-sm` (7px), `--radius-md` (10px), and `--radius-lg` (14px). Pills are appropriate for small badges and status labels.
- Follow neighboring component spacing. Favor compact, aligned groups with enough separation to distinguish sections.

## Layout and branding

- Preserve the poster-led, multi-column library as the default view. Artwork should dominate the library; titles, format badges, and actions support browsing without overwhelming posters.
- The main container is centered with 20px horizontal padding, a 960px normal maximum width, and a 1440px grid maximum width. Adapt columns and control groups to available space using the existing responsive rules.
- Keep the header small and integrated into the black canvas. Reuse the current Lumex icon assets and wordmark treatment; do not substitute a new symbol or emoji.
- Respect platform-specific titlebar spacing, native window controls, and draggable regions. Interactive controls inside a draggable header must remain `no-drag`.
- Keep transfer information, settings, drawers, and dialogs visually subordinate to the library. Group related actions and progressively reveal detailed information.

## Components and interaction

- Reuse `.btn`, `.btn-icon`, existing fields, badges, panels, and modal patterns. Primary actions use the light neutral accent with dark text; secondary controls use dark surfaces and subtle borders.
- Use the established small SVG line icons with `currentColor`, consistent stroke widths, and rounded caps where applicable. Give icon-only buttons accessible names.
- Distinguish hover, active, selected, disabled, loading, and error states. Preserve visible keyboard focus; the standard button focus treatment is a 2px accent outline with a 2px offset.
- Show the Watched indicator alongside the Resume timestamp when a rewatch is in progress.
- Keep transitions short and subtle. Honor reduced-motion preferences when adding animation.
- Use color alongside text or icons to convey status. Keep progress and errors understandable, and avoid using muted text for essential actions.
- Preserve keyboard access, semantic controls, dialog labels, and status announcements. Hidden scrollbars must not prevent scrolling or access to content.

## Reviewing UI changes

Check consistency with adjacent controls, text contrast, keyboard focus, long titles, empty/loading/error states, and narrow window layouts. For visual implementation changes, inspect the rendered UI using a local media fixture and follow the playback verification instructions in [AGENTS.md](AGENTS.md). Leave installed app instances and active transfers running. Update this guide when an intentional theme change establishes a new convention.

## Native macOS playback controls

The helper owns a transparent AppKit HUD above its Metal video surface. Following the Apple TV scale reference, circular transport targets sit at the center with generous spacing, volume sits at the top right, and the movie title and track icons sit above a nearly full-width bottom scrubber. HUD dimensions scale with the viewport within a 0.75–1.25 range; screen margins are 12 times that scale. Elapsed and remaining timestamps sit at opposite ends. A black bottom fade supports legibility, while volume, timeline, and track controls use clear native Liquid Glass for greater translucency and less frosting on macOS 26+. Transport uses clear native glass surfaces hosting borderless buttons, with 16pt of scaled overflow space and unclipped bounds for press animation. Older macOS uses AppKit visual-effect materials and native buttons. Glass surfaces use their documented content views so controls remain interactive. Sliders use gray tracks and visible neutral knobs; transient popovers retain dark surfaces. System symbols carry accessible action names. Track choices use transient native popovers with clear Liquid Glass cards. The open Audio/Subtitles trigger gets a separate circular native glass highlight that fades over 160ms starting at menu dismissal, respecting Reduce Motion; clicking it again closes the menu. Controls wake on pointer activity and hide after 2.5 seconds away from controls.

Native track popovers cap their height at 420pt and shrink with the player window. Track choices scroll independently above persistent subtitle settings. Subtitle size and HDR brightness use the same native glass pill surfaces and neutral slider cells as volume, retaining AppKit keyboard access. Each setting keeps its label above the glass surface.

Track popover content has explicit 12pt outer insets. Single-line track names truncate at the tail, reserve room for the scroll indicator, and expose the full name through a tooltip and accessibility label. Subtitle glass sliders have 16pt horizontal and 4pt vertical internal padding.

The native macOS player uses edge-to-edge video with transparent titlebar chrome and no toolbar strip. Native traffic-light buttons overlay the video; the top region remains draggable.

Audio/Subtitles triggers use square 30pt bounds and fixed circular selection geometry. Only selection opacity animates; the enclosing glass pill has native press expansion disabled so repeated toggles cannot compound sizing.

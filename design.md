# Lumex design guide

Lumex is a quiet, dark, cinema-focused desktop app. Movie artwork is the focus; the interface around it is black, neutral grays, compact controls, and restrained status colors.

Exact tokens, sizes, and breakpoints live in [styles.css](app/src/renderer/styles.css). Reuse existing variables and components (`.btn`, `.btn-icon`, fields, badges, panels, dialogs, menus) before adding new ones.

## Theme

- Surfaces: `--bg`, `--surface`, `--surface-2`, `--surface-hover`, `--surface-active`. Borders are faint white overlays (`--border`, `--border-strong`, `--divider`).
- Text: `--text`, `--text-2`, `--muted`. Don't use muted text for essential actions.
- Primary actions use the light neutral `--accent` with `--on-accent` text; secondary controls are dark surfaces with subtle borders.
- Color is for status only: `--green` ok, `--yellow` attention, `--red` errors/destructive. Pair it with text or an icon. No new brand accent, no colorful gradients (the ambient base glow is the single exception and stays stationary, subtle and off the pane card).
- Button levels, where a list has both: `.btn-primary` acts on the whole group, a gray button on one row, and plain text leaves things as they are. Never put lookalike buttons side by side.
- Type: system stack (`-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", …`), compact — ~12–13px body/controls, 11–12px metadata, 14–15px section headings.
- Radii: `--radius-sm` / `--radius-md` / `--radius-lg`. Pills for small badges and status labels.

## Popups

Menus, dropdowns, toasts, dialogs and the player's track menus share one look, like projection-booth hardware rather than a web app. The tokens are `--pop-*` and `--font-mono` in styles.css; Web Sharing's tokens.css mirrors them.

- Surface: opaque `--pop-bg` near-black, a 1px `--pop-border` hairline, `--pop-radius` (3px) corners, the tight `--pop-shadow`. No blur, no gradient sheen, no white-alpha rims.
- Rows sit 4px in from the edge with `--pop-control-radius` (2px) corners; hover is a flat `--pop-hover` fill with brighter text. Separators run the full width.
- Selection is a check (a left check column in track menus, the trailing check in dropdowns), never a filled pill.
- Shortcuts, timecodes, track notes and section labels use `--font-mono` at 11px in sentence case, not tracked uppercase.
- Buttons inside popups use `--pop-control-radius` (2px); in Settings, where they sit in rows, they keep `--radius-sm`. Sliders, the seek bar and the player's transport buttons keep their own look.
- Quick toggles (Watched, Favorite, Watchlist) are one row of icon buttons, not a text row each; the row names the hovered icon.
- The Windows player paints the same look; the macOS player keeps Liquid Glass. The Tizen TV app keeps its own focus-driven style.

## Movie page hero

Quiet: the artwork carries the page, and the text sits on it with as few parts as possible.

- Title, then the facts as one `--font-mono` line, then the synopsis with a plain-text More. No ruled cells or boxed groups.
- Play is the only filled control (light `--accent`, `--pop-radius` corners). Watched, Favorite, Watchlist, Share to TV and ⋯ are bare icons with no border or fill until hover; state shows only as icon color.
- Backdrops show as a mono `1 / 5` counter that steps to the next one, not dots.
- On phones (640px and narrower) the uncropped 16:9 backdrop sits on top with the text below it, Play fills the width, and the bare icons get a short caption underneath.

## Layout

- Two layers: a translucent base layer holding the sidebar, and an opaque raised pane card (`.main-pane`) that scrolls on its own. Never make the card darker than the base.
- Web Sharing on phones (640px and narrower) swaps the sidebar for a bottom tab bar: Home, Search, Me. Me holds the Library lists and the device settings as grouped rows. The active tab shows only as brighter text, never a filled pill.
- Artwork dominates: the poster grid is the default library view, and posters are artwork only (details live on the movie page).
- Respect platform titlebars: traffic lights on macOS, caption buttons and the caption strip on Windows. Controls inside drag regions must be `no-drag`.

## Interaction

- Focus: never draw focus rings. Keyboard focus reuses the hover style — pair each `X:hover` with `body.keyboard-nav X:focus-visible`.
- Cursor: controls keep the arrow (`cursor: default`); only real links (`a[href]`, `.link-btn`) get the pointer.
- Motion: short and subtle, using the sidebar curve (`--sidebar-ease`). Every animation must be off with reduced motion. Polls and background re-renders never replay entry animations.
- Settings save as they change; only text fields have a Save button.
- Reversible actions apply immediately and offer Undo in a toast; actions that delete files or library entries confirm first.
- Icons: small SVG line icons with `currentColor`. Icon-only buttons need accessible names.
- TV app (`tv/tizen/`): the remote has no hover, so focus is the hover style made louder (light `--accent` fill on buttons, a white ring and slight scale on cards). Its tokens mirror styles.css.

## Native players

The macOS (AppKit) and Windows (painted GDI+) playback HUDs are native and live outside styles.css. All players share the macOS layout and scale: back / play-pause / forward in the middle of the picture (52, 76, 52px); at the bottom a 1080px column with the seek line and its times on the bottom row and, above it, the title on the left and volume, track tools and fullscreen on the right. The macOS player draws these on Liquid Glass. The Windows player and the Web Sharing player draw them as bare icons with a soft shadow over the bottom fade: no plates and no imitation glass. On phones the Web Sharing player switches to a larger touch layout: Back and the title top-left, a wide 56/84px centre transport, and the seek line above centred track tools that carry text labels in landscape. There, Audio and Subtitles share one button, and the track menus open full screen over the blurred picture (the Audio & subtitles page pauses playback). Playback info is the macOS inspector's card everywhere: two columns of label · value rows under small caps section headers.

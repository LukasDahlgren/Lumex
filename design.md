# Lumex design guide

Lumex is a quiet, dark, cinema-focused desktop app. Movie artwork is the focus; the interface around it is black, neutral grays, compact controls, and restrained status colors.

Exact tokens, sizes, and breakpoints live in [styles.css](app/src/renderer/styles.css). Reuse existing variables and components (`.btn`, `.btn-icon`, fields, badges, panels, dialogs, menus) before adding new ones.

## Theme

- Surfaces: `--bg`, `--surface`, `--surface-2`, `--surface-hover`, `--surface-active`. Borders are faint white overlays (`--border`, `--border-strong`, `--divider`).
- Text: `--text`, `--text-2`, `--muted`. Don't use muted text for essential actions.
- Primary actions use the light neutral `--accent` with `--on-accent` text; secondary controls are dark surfaces with subtle borders.
- Color is for status only: `--green` ok, `--yellow` attention, `--red` errors/destructive. Pair it with text or an icon. No new brand accent, no colorful gradients (the ambient base glow is the single exception and stays stationary, subtle and off the pane card).
- Type: system stack (`-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", …`), compact — ~12–13px body/controls, 11–12px metadata, 14–15px section headings.
- Radii: `--radius-sm` / `--radius-md` / `--radius-lg`. Pills for small badges and status labels.

## Layout

- Two layers: a translucent base layer holding the sidebar, and an opaque raised pane card (`.main-pane`) that scrolls on its own. Never make the card darker than the base.
- Artwork dominates: the poster grid is the default library view, and posters are artwork only (details live on the movie page).
- Respect platform titlebars: traffic lights on macOS, caption buttons and the caption strip on Windows. Controls inside drag regions must be `no-drag`.

## Interaction

- Focus: never draw focus rings. Keyboard focus reuses the hover style — pair each `X:hover` with `body.keyboard-nav X:focus-visible`.
- Cursor: controls keep the arrow (`cursor: default`); only real links (`a[href]`, `.link-btn`) get the pointer.
- Motion: short and subtle, using the sidebar curve (`--sidebar-ease`). Every animation must be off with reduced motion. Polls and background re-renders never replay entry animations.
- Reversible actions apply immediately and offer Undo in a toast; actions that delete files or library entries confirm first.
- Icons: small SVG line icons with `currentColor`. Icon-only buttons need accessible names.
- TV app (`tv/tizen/`): the remote has no hover, so focus is the hover style made louder (light `--accent` fill on buttons, a white ring and slight scale on cards). Its tokens mirror styles.css.

## Native players

The macOS (AppKit, Liquid Glass) and Windows (painted Fluent) playback HUDs are native and live outside styles.css. Each should feel native to its platform rather than copy the other.

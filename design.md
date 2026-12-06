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
- The main window defaults to 108% app zoom on Windows, using Task Manager’s navigation density as a reference. macOS defaults to 92%. App zoom applies on top of the OS display scale, and View → Actual Size restores the platform default.
- Text subtitles use bundled Inter Regular for a clean, consistent appearance on macOS and Windows. Preserve subtitle size and brightness controls and authored ASS styling; bitmap subtitles retain their original lettering.
- Keep typography compact: most controls and body copy are around 12–13px, metadata around 11–12px, and section headings around 14–15px. The sidebar wordmark shares the navigation labels’ 13px size and medium weight. Larger dialog headings are used selectively.
- Establish hierarchy with size, weight, and the three text tones. Keep labels short and supporting explanations readable; allow long paths and messages to wrap where needed.
- Reuse `--radius-sm` (7px), `--radius-md` (10px), and `--radius-lg` (14px). Pills are appropriate for small badges and status labels.
- Follow neighboring component spacing. Favor compact, aligned groups with enough separation to distinguish sections.

## Layout and branding

- On macOS, use the app’s system icon for the Lumex Player, Lumex Drive, and packaged Electron helper bundles. Name helpers by role in their bundle display names.
- Preserve the poster-led, multi-column library as the default view. Artwork should dominate the library; titles, format badges, and actions support browsing without overwhelming posters.
- The window has two layers. The base layer (`--base`, currently `--surface-2` `#141414`) holds the sidebar with no divider. The main pane is a card above it: inset by `--pane-inset` (8px) from the right and bottom edges and by `--pane-top` from the top (8px on macOS, the caption-strip height on Windows), with `--pane-radius` (12px) corners, a `--bg` black fill, and a 1px `--border-strong` edge. The card scrolls on its own (`.main-pane`, not the window), so page code reads and restores scroll on the pane, and dialog scroll locks target the pane. Titlebar fades sit on the card's top edge, not on the base-layer gap. Keep the base opaque until a blur/transparency treatment is designed for both platforms.
- Navigation lives in a fixed 240px left sidebar on the base layer with a top drag region for native window controls, a compact search field below the branding, then `Add Movie` and primary navigation (`All Movies`), a `Library` section (`Not Watched`, `Watched`, `Recently Played`, `Archived`), a `Folders` section with a `+` create trigger, and `Settings` pinned to the sidebar footer. Active sidebar rows use a subtle translucent pill (`rgba(255, 255, 255, 0.11)`).
- Below 960px of window width (CSS pixels), the sidebar folds away: it slides out to the left while the main pane widens over the same 0.32s `cubic-bezier(0.32, 0.72, 0, 1)` curve. A floating rail in the titlebar row (beside the traffic lights on macOS) holds a panel-left-open toggle and, on the movie page, a Back button; over artwork its buttons get a dark blurred backing. The toggle reopens the sidebar as an overlay with a shadow and a dimmed scrim, and the brand row shows a panel-left-close button. Choosing a destination, clicking the scrim, or pressing Escape closes it, and `/` opens it to search. Honor reduced motion by switching these transitions off.
- The main container sits inside the pane card with 20px horizontal padding, a 960px normal maximum width, and a 1440px grid maximum width. Adapt columns and control groups to available space using the existing responsive rules.
- Keep the header compact and integrated into the black canvas, pairing the update controls and activity meter on the left with primary actions (`TV Sharing`, `Sync`) on the right. Place the Lumex name and 24px icon in the sidebar brand row: 44px tall below an 8px drag strip on Windows, and 56px tall to the right of the traffic lights on macOS. On Windows, line up the Back chevron with the sidebar row icons (20px from the sidebar edge); on macOS, clear the traffic lights (94px from the left edge), leaving 10px between Back, the icon, and the name. Sidebar rows are 36px tall with 18px icons and a 12px icon-to-label gap; sections are separated by 20px, and the search field has 8px above and 16px below.
- Respect platform-specific titlebar spacing, native window controls, and draggable regions. Interactive controls inside a draggable header must remain `no-drag`.
- On Windows, the native minimize, maximize, and close buttons sit in a caption strip on the base layer (`--pane-top` = `env(titlebar-area-height)`), and the pane card starts below them; the strip is a drag region. Don't let the card or its controls run under the caption buttons. On the movie page, the backdrop controls and three-dot menu sit 16px from the card's top on Windows (46px on macOS, clear of the titlebar drag strip). With the sidebar folded, the rail sits in that strip.
- On Windows, place the minimize, maximize/restore, and close buttons at the top-right of the video in windowed playback. Keep the rest of the top edge clear and use mpv's resize frame. The playback overlay uses compact spacing at narrow window widths.
- Transfers always run **Clean container** inline (lossless sandboxed remux to MKV at network speed), so Transfer Options omit a container-clean toggle and keep only the unchecked **Deep clean** checkbox, whose label says the container is cleaned at full speed and the re-encode runs afterwards in the background. Retain the existing compact checkbox and options-grid styling.
- Deep Clean never runs inside a transfer. Background Deep Cleans appear in a **Deep Clean queue** section of the Transfers panel (below queued transfers), not in the transfer lists. Each row reuses the transfer card with a `Deep Clean` pill and shows one state: `Queued · n`, `Deep cleaning` (progress bar, percent of the original read, source read speed and a `~` ETA, plus the note that the re-encoded size is unknown) or `Failed` (reason, the line that the original is unchanged, and a Retry button). Waiting rows have compact up and down icon buttons (disabled at the ends, with accessible names); every row has a stop or remove button, and stopping a running row uses the same confirmation as a transfer. The header carries the only setting, **Only start when nothing is playing**. A waiting or failed queue keeps the Transfers panel reachable with a neutral `n Deep Cleans waiting` or `failed` title. Never describe the source-read percentage as an upload total.
- Streaming transfer cards keep the known **Source size** visible when the processed output total is unknown. Do not use the source byte count as an exact remux/re-encode upload total or percentage.
- Prefix an estimated streaming upload ETA with `~`. Show elapsed time when the remaining upload time cannot be estimated.
- Keep transfer information, settings, drawers, and dialogs visually subordinate to the library. Group related actions and progressively reveal detailed information.
- Lead the Edit movie dialog with the poster and movie details. Make the poster, title, and year directly clickable to open their editors. Place the filename editor, reprobe, and Clean movie (for TV/DLNA) below the overview, and show Save changes when there is a draft.
- Open the movie page when the user selects a library card or row. Use a wide backdrop with a dark fade when available. Shuffle the up to five selected TMDB backdrops when the page opens and start with a different image from the previous opening in the same app session when possible. Keep that order while the page is open and rotate with a 600ms crossfade every 8 seconds, plus a compact previous/next and dot control left of the three-dot menu, and Left/Right arrow keys. Pause rotation while the pointer or focus is on that control or the window is hidden, and show no controls for a single image. With reduced motion, skip auto-rotation and the crossfade but keep the controls. Drop a backdrop that fails to load and keep the rest, and a compact poster and summary when it is missing. Put Play or Resume and Share to TV for available cloud movies in the artwork area. Place secondary actions in a three-dot menu at the top-right under the native window controls.
- Hide the library toolbar and browsing controls on the movie page. Size the hero to the backdrop's 16:9 ratio (400px minimum, at most the window height) and show the whole image with `contain`, never cropping the sides. Run the backdrop flush to the top and both sides of the main pane, with a top fade under the native window controls. Use the same horizontal inset for the movie summary and management actions.
- Open with the full-size dark backdrop layout while artwork metadata and images load. Use the compact poster layout if the lookup finishes without usable artwork.
- Let the backdrop occupy most of the movie page’s first screen. Set a compact title, genres, expandable synopsis, and format details near the lower left. Use rounded playback actions and place cast at the lower right on wide layouts.
- Place an icon-only Favorites button next to Play on the movie page, using the same neutral styling as Share to TV. Use a gray outline star that fills amber when selected.
- Use a compact row with middle dots between year, runtime, resolution, and the format logo when available. Use the horizontal [Dolby Vision logo](https://news.dolby.com/en-WW/images/413940/) for Dolby Vision and the generic [HDR mark](https://standardicon.com/icons/hdr/) for other HDR formats. Match the library poster’s muted blue 4K label. Put technical file metadata in File details and watched controls in the three-dot menu.
- Show About the movie below the artwork when credits, cast, release, production information, or an IMDb rating are available. Use responsive columns on the existing dark surface and omit missing fields.
- Show the matched TMDB original-language title on the movie page and in the library grid and list when available. Keep the custom title searchable and editable, and display it while a match is unavailable. Use the original-language title in TMDB poster search results when provided.
- Keep File details below the movie overview and outside the opening viewport. Use responsive Information, Video & audio, and File columns as well as an Edit movie button. The File details action in the three-dot menu and the library jumps to this section. Show only available metadata, including track counts when language and accessibility labels are unavailable.
- Place Archive and Delete near the bottom of the movie page’s top-right three-dot menu, with Archive immediately above Delete. Use the existing destructive menu styling for Delete.
- Put Back immediately to the left of the Lumex icon in the sidebar. Hide it entirely while it is disabled, so the icon lines up with the sidebar row icons; when it becomes available it expands in and the icon and name slide right over the sidebar motion curve. Enable it on the movie page. Returning with Back restores the library view, its scroll position, and focus on the movie.

## Components and interaction

- Show resolution as plain text at the right edge of the title row below the poster. Use muted blue for 4K and white HD for 1080p and 720p. Keep detailed format metadata in the movie details.

- In the library grid, truncate long poster titles at rest. Hovering over a card or focusing it with the keyboard scrolls an overflowing title back and forth. With reduced motion enabled, retain the ellipsis and full-title tooltip.

- Reuse `.btn`, `.btn-icon`, existing fields, badges, panels, and modal patterns. Primary actions use the light neutral accent with dark text; secondary controls use dark surfaces and subtle borders.
- Use the established small SVG line icons with `currentColor`, consistent stroke widths, and rounded caps where applicable. Give icon-only buttons accessible names.
- Distinguish hover, active, selected, disabled, loading, and error states. Preserve visible keyboard focus; the standard button focus treatment is a 2px accent outline with a 2px offset.
- Show the Watched indicator alongside the Resume timestamp on library cards when a rewatch is in progress.
- Show Favorites in the Library sidebar. Use an outline star in the movie context menu. On library posters, show favorite (filled amber star), cleaned for TV/DLNA (light blue shield) and watched (green check) as plain glyphs with a soft shadow in the lower-left corner, only on hover, selection, or keyboard focus. Do not put them in chips or keep them visible at rest; the line under the poster already says Watched.
- Keep transitions short and subtle. Honor reduced-motion preferences when adding animation.
- When a movie page opens, slide its content up from the bottom of the window using the sidebar's 320ms easing. Show the page immediately with reduced motion.
- Use color alongside text or icons to convey status. Keep progress and errors understandable, and avoid using muted text for essential actions.
- Preserve keyboard access, semantic controls, dialog labels, and status announcements. Hidden scrollbars must not prevent scrolling or access to content.

## Reviewing UI changes

Check consistency with adjacent controls, text contrast, keyboard focus, long titles, empty/loading/error states, and narrow window layouts. For visual implementation changes, inspect the rendered UI using a local media fixture and follow the playback verification instructions in [AGENTS.md](AGENTS.md). Leave installed app instances and active transfers running. Update this guide when an intentional theme change establishes a new convention.

## Native macOS playback controls

The helper owns a transparent AppKit HUD above its Metal video surface. Following the Apple TV scale reference, circular transport targets sit at the center with generous spacing, volume sits at the top right, and the movie title and track icons sit above a nearly full-width bottom scrubber. HUD dimensions scale with the viewport within a 0.75–1.25 range; screen margins are 12 times that scale. Elapsed and remaining timestamps sit at opposite ends. A black bottom fade supports legibility, while volume, timeline, and track controls use clear native Liquid Glass for greater translucency and less frosting on macOS 26+. Transport uses clear native glass surfaces hosting borderless buttons, with 16pt of scaled overflow space and unclipped bounds for press animation. Older macOS uses AppKit visual-effect materials and native buttons. Glass surfaces use their documented content views so controls remain interactive. Sliders use gray tracks and visible neutral knobs; transient popovers retain dark surfaces. System symbols carry accessible action names. Track choices use transient native popovers with clear Liquid Glass cards. The open Audio/Subtitles trigger gets a separate circular native glass highlight that fades over 160ms starting at menu dismissal, respecting Reduce Motion; clicking it again closes the menu. Controls wake on pointer activity and hide after 2.5 seconds away from controls.

Native track popovers cap their height at 420pt and shrink with the player window. Track choices scroll independently above persistent subtitle settings. Subtitle size and HDR brightness use the same native glass pill surfaces and neutral slider cells as volume, retaining AppKit keyboard access. Each setting keeps its label above the glass surface.

Track popover content has explicit 12pt outer insets. Single-line track names truncate at the tail, reserve room for the scroll indicator, and expose the full name through a tooltip and accessibility label. Subtitle glass sliders have 16pt horizontal and 4pt vertical internal padding.

The native macOS player uses edge-to-edge video with transparent titlebar chrome and no toolbar strip. Native traffic-light buttons overlay the video; the top region remains draggable.

Audio/Subtitles/Info triggers use square 30pt bounds and fixed circular selection geometry. Both the enclosing glass pill and the circular selection glass enable native interactive Liquid Glass hover/press animation with unclipped bounds.

The native HUD fades all controls and its bottom gradient together over 250ms at the end of the idle timeout, using smooth easing and an immediate hide with Reduce Motion. Cursor visibility follows the idle HUD only while playback has focus.

Native audio/subtitle choices lead with the language, then recognized role flags and codec/channel metadata. Release filenames are not menu labels; retain the original title in the tooltip. Unknown languages retain their track ID, and tracks are never merged by label.

In the native subtitle picker, Off stays first, followed by container-default tracks, then the remaining tracks in source order. Ordering does not change the selected subtitle.

macOS audio and subtitle popovers show English, Swedish, unknown-language tracks, and Off by default. When other languages exist, a borderless Show all tracks row uses the existing track typography and spacing; Show English / Swedish restores the filter. Each menu remembers its own toggle for the player session. Toggle updates stay inside the existing native popover and preserve subtitle settings, glass surfaces, and the active playback selection.

Pressing `Shift+I` toggles a non-interactive two-column playback inspector card anchored below the top-right volume pill. An `info.circle` trigger sits to the right of the Subtitles button in the same glass pill and opens the inspector as a transient native popover with the same circular glass highlight and opening animation as Audio and Subtitles. It uses a dark-tinted clear native glass surface (or HUD visual-effect material on older macOS) with tabular numerals for live video, HDR/output, audio, streaming, and playback-health stats, and the `Shift+I` overlay remains visible independently of the auto-hiding transport HUD.

## Native Windows playback controls

New player windows open in borderless fullscreen over the open library. The player window stays out of the Windows taskbar and Alt+Tab. Selecting Lumex from the taskbar or tray brings the current movie forward. Clicking directly in the library gives the library focus.

The first exit from fullscreen fits the movie's aspect ratio within a 1920 × 1200 area centered on the display. On smaller displays, the window scales down proportionally to fit. Later fullscreen toggles preserve the window's size and position. The restored window uses Windows' standard rounded corners. Fullscreen uses square corners.

Dragging a window edge preserves the video's display aspect ratio and anchors the middle of the opposite edge. Corner drags anchor the opposite corner. The minimum size is 480 × 270 device-independent pixels for landscape video, reversed for portrait video and adjusted to preserve the aspect ratio. The playback controls, caption, and inspector hide during the resize. Releasing the edge brings back the playback controls and any open inspector at the new size. Windowed control dimensions stay steady until the window is too narrow to fit the buttons, while the seek bar stretches with the window.

In windowed playback, the top edge of the video doubles as a drag region. While the transport is visible, the movie title uses Segoe UI Semibold and sits with the window buttons over a dark gradient that fades into the picture. Match Lumex's caption controls with thin white symbols, rounded maximize and restore corners, and no dark stroke around the glyphs. When the transport hides, only the minimize, maximize or restore, and close icons remain. Moving the pointer out of the window starts the transport and title-gradient fade immediately.

While a movie opens, the player shows a black canvas with a small centered progress ring until playback starts. The ring's arc turns and breathes continuously, then the canvas fades out over about 250 ms instead of cutting to the picture. The ring stays still and the canvas hides instantly if Windows animations are off.

The transport and its bottom gradient fade out (about 0.3 s) with the cursor after 1.5 seconds of inactivity, and fade back in over 0.2 s. The caption bar, title and bottom scrim share the transport's eased fade so the top and bottom move as one. Pointer or keyboard activity wakes them. The transport stays up during buffering after playback has started, an active scrub, or a hover that began with pointer activity. The cursor hides only over the active player, and the inspector has its own visibility.

`Shift+I` fades in a dark acrylic-style, two-column inspector card above the video with live video, HDR/output, audio, player buffer, and playback-health values. The card stays above the transport, leaves focus with playback, and uses an em dash for unavailable values. Escape closes the inspector first, then exits fullscreen.

**Windows playback chrome (Fluent).** The Windows transport is a Windows 11 Fluent equivalent of the macOS clear-glass HUD, not a copy of it. It is painted rather than blurred: DWM acrylic only blurs whole window rectangles, so it cannot shape circles or pills, and the player's video lives in a separate window the overlay cannot sample. Popups and the inspector use a dark translucent fill, a faint top sheen, a 1 px light surface stroke, and a soft shadow that never shows through the surface. The transport itself has no surface.

The controls sit directly on a deep bottom scrim (up to 320 DIP tall, easing to about 84% black) with no bar or card behind them, laid out in a 16 DIP-inset area up to 1080 DIP wide. Time labels and the fullscreen title get a soft 1 DIP drop shadow, and every button's hover, press and active state is a circular white glow. The top row holds elapsed time, the seek slider and remaining time. The bottom row holds mute and volume on the left, back 10, play/pause and forward 10 in the centre, and Audio, Subtitles, Info and Fullscreen on the right. In fullscreen the title sits directly above the controls, left-aligned with its edge (no top scrim); windowed mode keeps it top-left in the caption bar. The play button keeps a faint resting disc so the primary action is easy to find.

The seek fill and subtitle-menu sliders use the Windows accent colour (lifted toward white for dark surfaces; a grey system accent therefore looks near-white) while the volume fill stays white; the active track menu button shows a small accent bar under its icon. Skip icons are circular arrows whose arrowheads sit at the end of the arc, facing the direction of travel (forward turns clockwise, back counter-clockwise).

Everything animates: hover, pressed (a small press squash), play/pause crossfade, mute and fullscreen glyph morphs, slider thickness and knob growth, tooltips that appear after a 0.5 s rest, and a time bubble that follows the pointer over the seek bar. Track menus scale in from their button, morph between Audio, Subtitles and Info (and when Show all tracks changes their height), use one highlight that glides between rows, scroll smoothly, and fade out on dismissal. All of this snaps instantly when Windows animations are off. The mouse wheel over the volume control changes volume in steps of 5.

Space toggles pause and F or F11 toggles fullscreen from the video or a focused control. The window's maximize button enters that same fullscreen mode. Left and Right seek five seconds and Up and Down seek one minute. With the seek bar focused, Left and Right keep their half-second adjustment. Tab moves focus through the native controls.

Windows audio and subtitle menus show English, Swedish, unknown-language tracks, and Off by default. When other languages exist, a Show all tracks row reveals them; Show English / Swedish restores the filter. Each menu keeps its own toggle for the player session. Filtering never changes the selected track or the source file.

## Add Movie dialog

The sidebar’s Add Movie action opens a centered dialog up to 500px wide over the dimmed, blurred library. Direct URL is the default and most-used source, so the Source switch is a compact pill beside the dialog title (icon, label, chevron); it opens the same floating dark menu with option descriptions. Encrypt from Cloud reuses the custom dropdown for the source cloud remote. All four source panes share a consistent resting minimum height so switching modes never jumps the dialog size. Transfer options expand below the source fields in a single-column inset panel, animating their height open and closed over the 0.26s sidebar curve (instant with reduced motion); collapsed options are inert. The footer's left side holds an "Add to folder" picker for the app's own library folders (the sidebar collections), shared by every source mode: a compact dropdown (No folder plus each folder by name) and an icon-only New folder button that swaps in an inline name field (Enter creates the app folder, Escape cancels). It preselects the folder open in the sidebar, if any; transferred movies join it once they finish and Keep Local movies join it immediately. The Drive directory is a secondary "Drive location" dropdown inside Transfer options, never free text: Top level plus the cloud library's existing directories (derived from the library snapshot, nested ones indented) with a New folder button that creates the directory inside the current selection; session-created directories are tagged New, shared across panes, and created by rclone on the first transfer. The header and tinted action footer stay visible when the form scrolls. Escape closes an open dropdown first, and Cancel, Close, or Escape dismisses the dialog.

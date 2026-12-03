local mp = require "mp"

local windows = package.config:sub(1, 1) == "\\"
local macos = not windows and mp.get_property("platform") == "darwin"

-- Reserve HDR headroom for subtitles; compensate custom UI colors to keep
-- their white at 203 nits independently of the subtitle brightness setting.
local hdr_ceiling, ui_white = 1000, 203
local original_color = mp.get_property("sub-color", "#FFFFFFFF")
local subtitle_brightness = 100
local subtitle_size = mp.get_property_number("sub-scale", 1)
local settings_path = mp.command_native({ "expand-path", "~~/lumex-subtitles.json" })
local utils = require "mp.utils"
local function clamp(value, low, high) return math.max(low, math.min(high, value)) end
if type(settings_path) == "string" then
    local file = io.open(settings_path, "r")
    if file then
        local settings = utils.parse_json(file:read("*a"))
        file:close()
        if type(settings) == "table" then
            if type(settings.brightness) == "number" then subtitle_brightness = clamp(settings.brightness, 10, 500) end
            if type(settings.size) == "number" then subtitle_size = clamp(settings.size, 0.5, 2) end
        end
    end
end
local function save_subtitle_settings()
    if type(settings_path) ~= "string" then return end
    local file = io.open(settings_path, "w")
    if file then
        file:write(utils.format_json({ brightness = subtitle_brightness, size = subtitle_size }))
        file:close()
    end
end
local function decode_srgb(value)
    return value <= 0.04045 and value / 12.92 or ((value + 0.055) / 1.055) ^ 2.4
end
local function encode_srgb(value)
    return value <= 0.0031308 and value * 12.92 or 1.055 * value ^ (1 / 2.4) - 0.055
end
local function hdr_video()
    local gamma = mp.get_property("video-params/gamma", "")
    return gamma == "pq" or gamma == "hlg"
end
local function scale_color(rgb, multiplier)
    return (rgb:gsub("%x%x", function(component)
        local linear = decode_srgb(tonumber(component, 16) / 255)
        return string.format("%02X", math.floor(clamp(encode_srgb(linear * multiplier), 0, 1) * 255 + 0.5))
    end))
end
local gpu_overlay = mp.get_opt("lumex_overlay") == "1"
local function apply_subtitle_settings()
    local nits = clamp(ui_white * subtitle_brightness / 100, 10, hdr_ceiling)
    if gpu_overlay then
        -- When the GPU overlay is active, ASS OSD is not used for UI, so we can
        -- drive sub-hdr-peak and image-subs-hdr-peak directly for PGS/ASS/SRT HDR brightness.
        mp.set_property_number("sub-hdr-peak", nits)
        mp.set_property_number("image-subs-hdr-peak", nits)
        if not hdr_video() then
            local multiplier = clamp(subtitle_brightness / 100, 0.1, 1)
            local hex = original_color:match("^#(%x+)$")
            local alpha, rgb = "FF", "FFFFFF"
            if hex and #hex == 8 then alpha, rgb = hex:sub(1, 2), hex:sub(3)
            elseif hex and #hex == 6 then rgb = hex end
            mp.set_property("sub-color", "#" .. alpha .. scale_color(rgb, multiplier))
        else
            mp.set_property("sub-color", original_color)
        end
    else
        local multiplier = hdr_video() and nits / hdr_ceiling or subtitle_brightness / 100
        local hex = original_color:match("^#(%x+)$")
        local alpha, rgb = "FF", "FFFFFF"
        if hex and #hex == 8 then alpha, rgb = hex:sub(1, 2), hex:sub(3)
        elseif hex and #hex == 6 then rgb = hex end
        -- Normalize the configured hue, so gray cannot silently cap the maximum.
        local maximum = 0
        for component in rgb:gmatch("%x%x") do maximum = math.max(maximum, decode_srgb(tonumber(component, 16) / 255)) end
        if maximum > 0 then multiplier = multiplier / maximum else rgb = "FFFFFF" end
        mp.set_property("sub-color", "#" .. alpha .. scale_color(rgb, multiplier))
        mp.set_property_number("image-subs-hdr-peak", nits)
    end
    mp.set_property_number("sub-scale", subtitle_size)
    mp.set_property_number("user-data/lumex-sub-brightness", subtitle_brightness)
end
if not gpu_overlay then
    mp.set_property_number("sub-hdr-peak", hdr_ceiling)
end
apply_subtitle_settings()

local save_sub_timer
local function schedule_save_subtitle_settings()
    if save_sub_timer then save_sub_timer:kill() end
    save_sub_timer = mp.add_timeout(0.3, function()
        save_sub_timer = nil
        save_subtitle_settings()
    end)
end

mp.register_script_message("lumex-sub-scale", function(val)
    local n = tonumber(val)
    if not n then return end
    subtitle_size = clamp(n, 0.5, 2)
    apply_subtitle_settings()
    schedule_save_subtitle_settings()
end)

mp.register_script_message("lumex-sub-brightness", function(val)
    local n = tonumber(val)
    if not n then return end
    subtitle_brightness = clamp(n, 10, 500)
    apply_subtitle_settings()
    schedule_save_subtitle_settings()
end)

-- When the GPU-composited Electron overlay is active (default unless LUMEX_LEGACY_OSD=1),
-- keep only HDR subtitle headroom/brightness hooks and host key forwarding.
if mp.get_opt("lumex_overlay") == "1" then
    mp.observe_property("video-params/gamma", "string", apply_subtitle_settings)
    mp.observe_property("sid", "string", apply_subtitle_settings)
    mp.add_forced_key_binding("I", "lumex-playback-info", function()
        mp.commandv("script-message", "lumex-toggle-stats")
    end)
    if macos then
        mp.add_forced_key_binding("Meta+q", "lumex-quit-app", function()
            mp.commandv("script-message", "lumex-quit-app")
        end)
    end
    return
end

local overlay = mp.create_osd_overlay("ass-events")
local fade = mp.create_osd_overlay("ass-events")
local title_bar = mp.create_osd_overlay("ass-events")
overlay.z = 1
title_bar.z = 2
local title_height, caption_width = 56, 64
local captions = macos and { "close", "minimize", "maximize" } or { "minimize", "maximize", "close" }
local caption_pressed
local visible = false
local dragging = false
local pressed
local layout
local scale = 1
local frame
local title = ""
local picker
local picker_offset = 0
local picker_focus
local audio_items
local controls_data = ""
local areas = { "volume", "window", "transport", "details" }

local function ui_colors(data)
    local multiplier = hdr_video() and ui_white / hdr_ceiling or 1
    if windows then
        local gamma = mp.get_property("video-target-params/gamma", "")
        -- The output transfer function can differ from the source after tone mapping.
        if gamma == "srgb" or gamma == "bt.1886" or gamma:match("^gamma%d") then
            multiplier = 1.5
        end
    end
    if multiplier == 1 then return data end
    return (data:gsub("(\\[1234]?c&H)(%x+)&", function(tag, rgb)
        return tag .. scale_color(rgb, multiplier) .. "&"
    end))
end

local function rect(x, y, w, h)
    return { x = x, y = y, w = w, h = h }
end

local function hit(box, x, y)
    return box and x >= box.x and x < box.x + box.w
        and y >= box.y and y < box.y + box.h
end

local function set_area(name, box)
    if not box then
        mp.disable_key_bindings(name)
        return
    end
    mp.set_mouse_area(box.x * scale, box.y * scale,
        (box.x + box.w) * scale, (box.y + box.h) * scale, name)
    mp.enable_key_bindings(name)
end

local function path(x, y, color, drawing, alpha, scale_pct)
    local sc = scale_pct and math.abs(scale_pct - 100) > 0.05
        and string.format("\\fscx%.2f\\fscy%.2f", scale_pct, scale_pct) or ""
    frame[#frame + 1] = string.format(
        "{\\an7\\pos(%.2f,%.2f)\\bord0\\shad0\\1c&H%s&%s%s\\p1}%s",
        x, y, color, alpha and string.format("\\1a&H%02X&", alpha) or "", sc, drawing)
end

local function draw_controls(amount)
    if amount == 0 then
        if overlay.data ~= "" then
            overlay:remove()
            overlay.data = ""
        end
        return
    end
    local data = ui_colors(controls_data)
    if amount < 1 then
        local alpha = string.format("{\\alpha&H%02X&}", math.floor(255 * (1 - amount) + 0.5))
        data = data:gsub("[^\n]+", function(line) return alpha .. line end)
    end
    if overlay.data ~= data then
        overlay.data = data
        overlay:update()
    end
end

local function draw_fade(w, h, amount)
    if amount == 0 then
        fade:remove()
        return
    end
    frame = {}
    local depth = math.max(1, math.floor(h * 0.39))
    local start = h - depth
    local top = 0
    local base_opacity = 30
    local bottom_opacity = 153
    local opacity = math.floor(base_opacity * amount + 0.5)
    -- Merge rows with the same 8-bit alpha. Integer pixel boundaries keep the
    -- strips adjacent without drawing the same screen pixels dozens of times.
    for y = start, h do
        local position = (y - start) / depth
        local shade = base_opacity + (bottom_opacity - base_opacity) * position ^ 1.54
        local next_opacity = math.floor(shade * amount + 0.5)
        if next_opacity ~= opacity or y == h then
            if opacity > 0 then
                path(0, top, "000000", string.format("m 0 0 l %d 0 %d %d 0 %d",
                    w, w, y - top, y - top), 255 - opacity)
            end
            top, opacity = y, next_opacity
        end
    end
    fade.res_x, fade.res_y, fade.data = w, h, table.concat(frame, "\n")
    fade:update()
end

local fade_width, fade_height = 0, 0
local fade_amount, fade_target, fade_tick = 0, 0, 0
local function eased_fade()
    return fade_amount * fade_amount * (3 - 2 * fade_amount)
end

local fade_timer
fade_timer = mp.add_periodic_timer(1 / 30, function()
    local now = mp.get_time()
    local elapsed = now - fade_tick
    fade_tick = now
    if fade_target == 1 then
        fade_amount = math.min(1, fade_amount + elapsed / 0.36)
    else
        fade_amount = math.max(0, fade_amount - elapsed / 0.48)
    end
    local eased = eased_fade()
    draw_fade(fade_width, fade_height, eased)
    draw_controls(eased)
    if fade_amount == fade_target then fade_timer:kill() end
end)
fade_timer:kill()

local function update_fade(target, w, h)
    if w and (fade_width ~= w or fade_height ~= h) then
        fade_width, fade_height = w, h
        if fade_amount > 0 then
            draw_fade(w, h, eased_fade())
        end
    end
    if fade_target == target then return end
    fade_target = target
    fade_tick = mp.get_time()
    fade_timer:resume()
end

local function fill(box, color, radius, alpha)
    if box.w <= 0 or box.h <= 0 then return end
    if radius then
        local w, h = box.w, box.h
        local r = math.min(radius, w / 2, h / 2)
        local c = r * 0.55
        path(box.x, box.y, color, string.format(
            "m %.2f 0 l %.2f 0 b %.2f 0 %.2f %.2f %.2f %.2f l %.2f %.2f"
            .. " b %.2f %.2f %.2f %.2f %.2f %.2f l %.2f %.2f"
            .. " b %.2f %.2f 0 %.2f 0 %.2f l 0 %.2f b 0 %.2f %.2f 0 %.2f 0",
            r, w-r, w-r+c, w, r-c, w, r, w, h-r,
            w, h-r+c, w-r+c, h, w-r, h, r, h,
            r-c, h, h-r+c, h-r, r, r-c, r-c, r), alpha)
        return
    end
    path(box.x, box.y, color, string.format("m 0 0 l %.2f 0 %.2f %.2f 0 %.2f",
        box.w, box.w, box.h, box.h), alpha)
end

-- Fluid spring animation engine (runs at 60fps only while values are in motion).
local anim_states = {}
local anim_tick = 0
local anim_active = false
local anim_timer
local picker_shown = nil

local function get_spring(key, init)
    local s = anim_states[key]
    if not s then
        s = { val = init or 0, vel = 0 }
        anim_states[key] = s
    end
    return s
end

local function set_spring(key, val)
    local s = get_spring(key, val)
    s.val = val
    s.vel = 0
end

local function step_spring(key, target, stiffness, damping, dt, init)
    local s = get_spring(key, init ~= nil and init or target)
    if dt > 0 then
        local accel = (target - s.val) * stiffness - s.vel * damping
        s.vel = s.vel + accel * dt
        s.val = s.val + s.vel * dt
    end
    if math.abs(target - s.val) < 0.0015 and math.abs(s.vel) < 0.004 then
        s.val = target
        s.vel = 0
        return s.val, false
    end
    return s.val, true
end

local function wake_anim()
    if anim_timer and not anim_active then
        anim_active = true
        anim_tick = mp.get_time()
        anim_timer:resume()
    end
end

local function reset_animations()
    anim_states = {}
    picker_shown = nil
    anim_active = false
    if anim_timer then anim_timer:kill() end
end

local function label(x, y, align, value, size, style)
    frame[#frame + 1] = string.format(
        "{\\an%d\\pos(%.2f,%.2f)\\fnSegoe UI\\fs%d\\bord0\\shad0\\1c&HF3F3F3&%s}%s",
        align, x, y, size or 13, style or "", value)
end

local function escape_label(value)
    local clean = value:gsub("%c", " ")
    return mp.command_native({ "escape-ass", clean }) or ""
end

local icons = {
    play = "m 8 4.5 b 8 2 10 2 12.5 3.5 l 32.5 15.5 b 35 17 35 19 32.5 20.5 l 12.5 32.5 b 10 34 8 34 8 31.5",
    pause = "m 11 4.5 b 13.5 4.5 14.5 6 14.5 8 l 14.5 28 b 14.5 32.5 8 32.5 8 28 l 8 8 b 8 6 9 4.5 11 4.5"
        .. " m 25 4.5 b 27 4.5 28 6 28 8 l 28 28 b 28 32.5 21.5 32.5 21.5 28 l 21.5 8 b 21.5 6 22.5 4.5 25 4.5",
    back = "m 12 3.5 b 17.25 3.5 21.5 7.75 21.5 13 b 21.5 18.25 17.25 22.5 12 22.5"
        .. " b 6.75 22.5 2.5 18.25 2.5 13 b 2.5 10.1 3.8 7.5 5.85 5.75"
        .. " b 7 4.8 8.3 6.45 7.2 7.35 b 5.55 8.75 4.6 10.8 4.6 13"
        .. " b 4.6 17.1 7.9 20.4 12 20.4 b 16.1 20.4 19.4 17.1 19.4 13 b 19.4 8.9 16.1 5.6 12 5.6"
        .. " l 12 8.2 7.4 4.55 12 0.9",
    forward = "m 12 3.5 b 6.75 3.5 2.5 7.75 2.5 13 b 2.5 18.25 6.75 22.5 12 22.5"
        .. " b 17.25 22.5 21.5 18.25 21.5 13 b 21.5 10.1 20.2 7.5 18.15 5.75"
        .. " b 17 4.8 15.7 6.45 16.8 7.35 b 18.45 8.75 19.4 10.8 19.4 13"
        .. " b 19.4 17.1 16.1 20.4 12 20.4 b 7.9 20.4 4.6 17.1 4.6 13 b 4.6 8.9 7.9 5.6 12 5.6"
        .. " l 12 8.2 16.6 4.55 12 0.9",
    speaker = "m 2 6 l 5 6 9 3 b 10 2 11 3 11 4 l 11 14 b 11 15 10 16 9 15 l 5 12 2 12 b 1 12 1 11 1 10 l 1 8 b 1 7 1 6 2 6",
    sound_waves = {
        "m 13 6.2 b 15 7.2 15 10.8 13 11.8 l 12.1 10.9 b 13.7 10.1 13.7 7.9 12.1 7.1",
        "m 15.2 4.1 b 18.6 5.9 18.6 12.1 15.2 13.9 l 14.3 13 b 17.1 11.4 17.1 6.6 14.3 5",
        "m 17.4 2 b 22.2 4.6 22.2 13.4 17.4 16 l 16.5 15.1 b 20.6 12.8 20.6 5.2 16.5 2.9",
    },
    mute = "m 12 6 l 17 11 16 12 11 7 m 16 6 l 17 7 12 12 11 11",
    audio = "m 2 10 b 2 0 16 0 16 10 l 14.5 10 b 14.5 2 3.5 2 3.5 10"
        .. " m 4 9 b 6 9 6 10 6 12 l 6 14 b 6 17 2 17 2 14 l 2 12 b 2 10 2 9 4 9"
        .. " m 14 9 b 16 9 16 10 16 12 l 16 14 b 16 17 12 17 12 14 l 12 12 b 12 10 12 9 14 9",
    subtitles = "m 4 2 l 14 2 b 16 2 17 3 17 5 l 17 12 b 17 14 16 15 14 15 l 8 15 5 17 5 15 4 15 b 2 15 1 14 1 12 l 1 5 b 1 3 2 2 4 2"
        .. " m 4 3.5 b 3 3.5 2.5 4 2.5 5 l 2.5 12 b 2.5 13 3 13.5 4 13.5 l 6.5 13.5 6.5 14.5 7.8 13.5 14 13.5 b 15 13.5 15.5 13 15.5 12 l 15.5 5 b 15.5 4 15 3.5 14 3.5"
        .. " m 5 7 l 8 7 8 8.5 5 8.5 m 10 7 l 13 7 13 8.5 10 8.5 m 5 10 l 13 10 13 11.5 5 11.5",
    restore = "m 10 7.2 l 10 3.2 b 10 2.15 11.6 2.15 11.6 3.2 l 11.6 5.27 15.49 1.38"
        .. " b 16.24 0.63 17.37 1.76 16.62 2.51 l 12.73 6.4 14.8 6.4 b 15.85 6.4 15.85 8 14.8 8"
        .. " l 10.8 8 b 10.36 8 10 7.64 10 7.2"
        .. " m 8 10.8 l 8 14.8 b 8 15.85 6.4 15.85 6.4 14.8 l 6.4 12.73 2.51 16.62"
        .. " b 1.76 17.37 0.63 16.24 1.38 15.49 l 5.27 11.6 3.2 11.6 b 2.15 11.6 2.15 10 3.2 10"
        .. " l 7.2 10 b 7.64 10 8 10.36 8 10.8",
    close = "m 4.12 2.88 l 15.12 13.88 b 15.94 14.7 14.7 15.94 13.88 15.12"
        .. " l 2.88 4.12 b 2.06 3.3 3.3 2.06 4.12 2.88"
        .. " m 13.88 2.88 b 14.7 2.06 15.94 3.3 15.12 4.12 l 4.12 15.12 b 3.3 15.94 2.06 14.7 2.88 13.88",
}

local function button(box, icon, btn_scale)
    local s = btn_scale or 1
    local cx, cy = box.x + box.w / 2, box.y + box.h / 2
    local icon_x = cx - 9 * s
    local icon_y = cy - 9 * s
    local pct = s * 100
    if icon == "mute" then
        path(icon_x, icon_y, "F3F3F3", icons.speaker, nil, pct)
    end
    path(icon_x, icon_y, "F3F3F3", icons[icon], nil, pct)
end

local function volume_button(box, muted, fraction, btn_scale)
    if muted then
        button(box, "mute", btn_scale)
        return
    end
    local s = btn_scale or 1
    local cx, cy = box.x + box.w / 2, box.y + box.h / 2
    local icon_x = cx - 11 * s
    local icon_y = cy - 9 * s
    local pct = s * 100
    path(icon_x, icon_y, "F3F3F3", icons.speaker, nil, pct)
    local thresholds = { 0, 1 / 3, 2 / 3 }
    for i, wave in ipairs(icons.sound_waves) do
        local color = fraction > thresholds[i] and "F3F3F3" or "626262"
        path(icon_x, icon_y, color, wave, nil, pct)
    end
end

local function clock(seconds)
    local s = math.floor(math.max(0, seconds))
    if s >= 3600 then
        return string.format("%d:%02d:%02d", math.floor(s / 3600), math.floor(s / 60) % 60, s % 60)
    end
    return string.format("%d:%02d", math.floor(s / 60), s % 60)
end

local function transport_icon(box, icon, btn_scale)
    local s = btn_scale or 1
    local skip = icon == "back" or icon == "forward"
    local size = skip and 24 or 36
    local cx, cy = box.x + box.w / 2, box.y + box.h / 2
    local pct = s * 100
    path(cx - (size * s) / 2, cy - (size * s) / 2, "F3F3F3", icons[icon], nil, pct)
    if skip then
        local sc = math.abs(pct - 100) > 0.05 and string.format("\\fscx%.2f\\fscy%.2f", pct, pct) or ""
        label(cx, cy + s, 5, "10", 11, "\\b1" .. sc)
    end
end

local seek_style = {
    thickness = 3, hover_thickness = 5.5, drag_thickness = 6.2,
    knob = 7, hover_knob = 12.5, drag_knob = 14.5,
    track = "858585", played = "DADADA", knob_color = "EDEDED",
}
local volume_style = {
    thickness = 4, hover_thickness = 5.8, drag_thickness = 6.4,
    knob = 8, hover_knob = 12.5, drag_knob = 14.5,
    track = "626262", played = "EDEDED", knob_color = "FFFFFF",
}

local function slider(box, fraction, enabled, style, hover_t, drag_t)
    local ht = hover_t or 0
    local dt = drag_t or 0
    local thickness = math.max(1.5, style.thickness
        + (style.hover_thickness - style.thickness) * ht
        + (style.drag_thickness - style.hover_thickness) * dt)
    local y = box.y + box.h / 2
    local progress = box.w * clamp(fraction, 0, 1)
    local radius = thickness / 2
    fill(rect(box.x, y - radius, box.w, thickness), style.track, radius)
    fill(rect(box.x, y - radius, progress, thickness), style.played, radius)
    if enabled then
        local knob = math.max(3, style.knob
            + (style.hover_knob - style.knob) * ht
            + (style.drag_knob - style.hover_knob) * dt)
        fill(rect(box.x + progress - knob / 2, y - knob / 2, knob, knob), style.knob_color, knob / 2)
    end
end

local function slider_fraction(box, x)
    return math.max(0, math.min(1, (x - box.x) / box.w))
end

local function volume_limit()
    return math.max(1, math.min(100, mp.get_property_number("volume-max", 100)))
end

local function set_volume(x)
    local fraction = slider_fraction(layout.volume, x)
    mp.set_property_number("volume", fraction * (2 - fraction) * volume_limit())
    if mp.get_property_bool("mute") then mp.set_property_bool("mute", false) end
end

local audio_languages = {
    {"Arabic", "ar", "ara"}, {"Bengali", "bn", "ben"}, {"Cantonese", "yue"},
    {"Chinese", "zh", "zho", "chi", "cmn", "mandarin"}, {"Dutch", "nl", "nld", "dut"},
    {"English", "en", "eng"}, {"French", "fr", "fra", "fre"}, {"German", "de", "deu", "ger"},
    {"Gujarati", "gu", "guj"}, {"Hindi", "hi", "hin"}, {"Indonesian", "id", "ind"},
    {"Italian", "it", "ita"}, {"Japanese", "ja", "jpn"}, {"Kannada", "kn", "kan"},
    {"Korean", "ko", "kor"}, {"Malayalam", "ml", "mal"}, {"Marathi", "mr", "mar"},
    {"Polish", "pl", "pol"}, {"Portuguese", "pt", "por"}, {"Punjabi", "pa", "pan"},
    {"Russian", "ru", "rus"}, {"Spanish", "es", "spa"}, {"Swedish", "sv", "swe"},
    {"Tamil", "ta", "tam"}, {"Telugu", "te", "tel"}, {"Thai", "th", "tha"},
    {"Turkish", "tr", "tur"}, {"Ukrainian", "uk", "ukr"}, {"Urdu", "ur", "urd"},
    {"Vietnamese", "vi", "vie"},
}
local languages_by_code, languages_by_name = {}, {}
for _, language in ipairs(audio_languages) do
    languages_by_name[language[1]:lower()] = language[1]
    for i = 2, #language do languages_by_code[language[i]] = language[1] end
end
languages_by_name.mandarin = "Mandarin"

local audio_codecs = {
    aac = "AAC", ac3 = "Dolby Digital", eac3 = "Dolby Digital Plus", dts = "DTS",
    truehd = "Dolby TrueHD", flac = "FLAC", alac = "ALAC", opus = "Opus",
    vorbis = "Vorbis", mp3 = "MP3", ac4 = "Dolby AC-4",
}
local audio_title_codecs = {
    {"dts hd ma", "DTS-HD MA"}, {"dts hdma", "DTS-HD MA"}, {"dtshdma", "DTS-HD MA"},
    {"dts hd master audio", "DTS-HD MA"}, {"dts hd hra", "DTS-HD HRA"},
    {"dts hd high resolution audio", "DTS-HD HRA"}, {"dts x", "DTS:X"},
    {"dts", "DTS"}, {"dolby digital plus", "Dolby Digital Plus"},
    {"ddp", "Dolby Digital Plus"}, {"e ac 3", "Dolby Digital Plus"},
    {"eac3", "Dolby Digital Plus"}, {"dolby digital", "Dolby Digital"},
    {"ac 3", "Dolby Digital"}, {"ac3", "Dolby Digital"}, {"truehd", "Dolby TrueHD"},
    {"aac", "AAC"}, {"flac", "FLAC"}, {"alac", "ALAC"}, {"opus", "Opus"},
    {"vorbis", "Vorbis"}, {"mp3", "MP3"}, {"pcm", "PCM"},
}

local function audio_label(track)
    local original = (track.title or ""):gsub("%s+", " "):match("^%s*(.-)%s*$")
    local lower_title = original:lower():gsub("%f[%w]dd%s*%+", "ddp ")
    local bitrate_pattern = "([%d.,]+)%s*([km])b/?p?s%f[%A]"
    local words = " " .. lower_title:gsub("[^%w]+", " ") .. " "
    local tag = (track.lang or ""):lower()
    local language = languages_by_code[tag] or languages_by_name[tag]
        or languages_by_code[tag:match("^([a-z]+)[-_]")]
    if not language then
        for word in words:gmatch("%w+") do
            language = languages_by_name[word]
            if language then break end
        end
    end
    if not language and tag ~= "" and tag ~= "und" and tag ~= "mul" and tag ~= "zxx" then
        language = track.lang
    end

    local role
    if track["visual-impaired"] or words:find(" audio description ", 1, true)
        or words:find(" descriptive audio ", 1, true) or words:find(" audio descriptive ", 1, true) then
        role = "Audio Description"
    elseif track.commentary or words:find(" commentary ", 1, true) then
        role = "Commentary"
    end

    local title_codec
    for _, entry in ipairs(audio_title_codecs) do
        if words:find(" " .. entry[1] .. " ", 1, true) then
            title_codec = entry[2]
            break
        end
    end
    local codec = audio_codecs[track.codec]
    local profile = (track["codec-profile"] or ""):lower()
    if track.codec == "dts" then
        if title_codec and title_codec:sub(1, 3) == "DTS" and title_codec ~= "DTS" then
            codec = title_codec
        elseif profile:find("master", 1, true) then
            codec = "DTS-HD MA"
        elseif profile:find("high resolution", 1, true) then
            codec = "DTS-HD HRA"
        end
    end
    if track.codec and track.codec:match("^pcm_") then codec = "PCM" end
    codec = codec or title_codec or (track.codec and track.codec:upper())
    if (profile:find("atmos", 1, true) or words:find(" atmos ", 1, true))
        and (not codec or codec == "Dolby Digital Plus" or codec == "Dolby TrueHD") then
        codec = codec and codec .. " Atmos" or "Dolby Atmos"
    end

    local layout_name = track["demux-channels"] or ""
    local channels = layout_name:match("^(%d+%.%d+%.%d+)") or layout_name:match("^(%d+%.%d+)")
    if layout_name == "stereo" then channels = "Stereo" end
    if layout_name == "mono" then channels = "Mono" end
    local title_without_bitrate = lower_title:gsub(bitrate_pattern, "")
    channels = channels or title_without_bitrate:match("%f[%d]([1-9]%.%d%.%d)%f[%D]")
        or title_without_bitrate:match("%f[%d]([1-9]%.%d)%f[%D]")
    local channel_count = track["demux-channel-count"]
    if not channels and channel_count and channel_count > 0 then
        channels = ({ "Mono", "Stereo" })[channel_count] or (channel_count .. " ch")
    end

    local bitrate = track["demux-bitrate"]
    if bitrate and bitrate > 0 then
        bitrate = math.floor(bitrate / 1000 + 0.5)
    else
        local value, unit = lower_title:match(bitrate_pattern)
        if value and unit == "k" then value = value:gsub(",", "") end
        if value and unit == "m" then value = value:gsub(",", ".") end
        bitrate = tonumber(value)
        if bitrate and unit == "m" then bitrate = math.floor(bitrate * 1000 + 0.5) end
    end

    local details = {}
    if codec then details[#details + 1] = codec end
    if channels then details[#details + 1] = channels end
    if bitrate and bitrate > 0 then details[#details + 1] = bitrate .. " kbps" end
    local name = language
    if role then name = name and (name .. " · " .. role) or role end
    -- Keep descriptive titles when there is no language, role, or codec label.
    name = name or (not title_codec and original ~= "" and original) or ("Audio " .. track.id)
    return name, #details > 0 and table.concat(details, " · ") or nil, original ~= "" and original or nil
end

-- ASS does not ellipsize clipped text. Budget by UTF-8 character so truncation
-- never splits a multibyte character, and allow extra room for wide glyphs.
local function fit_label(value, width, size)
    local used, cutoff = 0, 0
    for start, char in value:gmatch("()([%z\1-\127\194-\244][\128-\191]*)") do
        local advance = #char > 1 and 1.05 or 0.66
        if char:match("^[ilI .,:;!|]$") then advance = 0.35 end
        if char:match("^[MWmw@]$") then advance = 0.96 end
        used = used + advance * size
        if used > width then return value:sub(1, cutoff) .. "…", cutoff end
        if used <= width - size then cutoff = start + #char - 1 end
    end
    return value, #value
end

local function draw_picker(x, y, viewport_width, dt)
    if picker then
        if picker_shown ~= picker then
            picker_shown = picker
            set_spring("picker", 0)
        end
    end
    local p_target = picker and 1 or 0
    local p_stiff = picker and 340 or 440
    local p_damp = picker and 22 or 34
    local p_t, p_anim = step_spring("picker", p_target, p_stiff, p_damp, dt, 0)
    if not picker and p_t <= 0.01 then
        picker_shown = nil
        set_spring("picker", 0)
        return false
    end
    if not picker_shown then return false end

    local active_picker = picker_shown
    local subtitles = active_picker == "subtitles"
    local property = subtitles and "sid" or "aid"
    local selected = mp.get_property_number(property)
    local items
    if subtitles then
        items = { { title = "Off", id = "no" } }
        for _, track in ipairs(mp.get_property_native("track-list", {})) do
            if track.type == "sub" then
                items[#items + 1] = { id = track.id, title = track.title or track.lang or ("Subtitle " .. track.id), external = track.external }
            end
        end
    else
        if not audio_items then
            audio_items = {}
            local matching_labels = {}
            for _, track in ipairs(mp.get_property_native("track-list", {})) do
                if track.type == "audio" then
                    local name, details, original = audio_label(track)
                    local key = name .. "\n" .. (details or "")
                    matching_labels[key] = (matching_labels[key] or 0) + 1
                    audio_items[#audio_items + 1] = {
                        id = track.id, title = name, details = details, original = original, key = key,
                    }
                end
            end
            for _, item in ipairs(audio_items) do
                if matching_labels[item.key] > 1 then item.title = item.title .. " (" .. item.id .. ")" end
            end
            if #audio_items == 0 then audio_items[1] = { title = "No audio tracks" } end
        end
        items = audio_items
    end

    local count = math.min(#items, 6)
    layout.picker_max_offset = #items - count
    picker_offset = math.max(0, math.min(picker_offset, layout.picker_max_offset))
    local anchor = layout[active_picker]
    local width, row_height = 220, 28
    if not subtitles then
        width, row_height = math.min(280, math.max(220, math.floor(viewport_width / 3.5))), 38
    end
    local height = 35 + count * row_height + (subtitles and 66 or 0)
    local left = math.max(5, math.min(viewport_width - width - 5, anchor.x + (anchor.w - width) / 2))
    local panel = rect(left, anchor.y - height - 5, width, height)
    if picker then
        layout.picker_panel = panel
        layout.picker_rows = {}
        layout.picker_items = items
        layout.subtitle_adjustments = {}
    end

    -- Apple-like popover growth anchored at the trigger button's center-top.
    local origin_x = anchor.x + anchor.w / 2
    local origin_y = anchor.y
    local p_scale = math.max(0.05, 0.22 + 0.78 * p_t)
    local p_opacity = clamp(p_t * 1.45, 0, 1)
    local p_alpha = p_opacity < 0.995 and math.floor(255 * (1 - p_opacity) + 0.5) or nil
    local p_alpha_tag = p_alpha and string.format("\\alpha&H%02X&", p_alpha) or ""
    local p_pct = p_scale * 100
    local p_scale_tag = math.abs(p_pct - 100) > 0.05
        and string.format("\\fscx%.2f\\fscy%.2f", p_pct, p_pct) or ""

    local function tbox(b, extra_scale)
        local sx = origin_x + (b.x - origin_x) * p_scale
        local sy = origin_y + (b.y - origin_y) * p_scale
        local sw, sh = b.w * p_scale, b.h * p_scale
        if extra_scale and math.abs(extra_scale - 1) > 0.002 then
            local cx, cy = sx + sw / 2, sy + sh / 2
            sw, sh = sw * extra_scale, sh * extra_scale
            sx, sy = cx - sw / 2, cy - sh / 2
        end
        return rect(sx, sy, sw, sh)
    end
    local function tpt(px, py)
        return origin_x + (px - origin_x) * p_scale, origin_y + (py - origin_y) * p_scale
    end
    local function tlabel(lx, ly, align, value, size, style, clip_box, extra_scale)
        local tx, ty = tpt(lx, ly)
        local s_tag = p_scale_tag
        if extra_scale and math.abs(extra_scale - 1) > 0.002 then
            local ep = p_pct * extra_scale
            s_tag = string.format("\\fscx%.2f\\fscy%.2f", ep, ep)
        end
        local c_tag = ""
        if clip_box then
            local cb = tbox(clip_box)
            c_tag = string.format("\\clip(%d,%d,%d,%d)",
                math.floor(cb.x), math.floor(cb.y),
                math.ceil(cb.x + cb.w), math.ceil(cb.y + cb.h))
        end
        label(tx, ty, align, value, size, (style or "") .. c_tag .. s_tag .. p_alpha_tag)
    end

    local tooltip
    fill(tbox(panel), "414141", 5 * p_scale, p_alpha)
    fill(tbox(rect(panel.x + 1, panel.y + 1, panel.w - 2, panel.h - 2)), "141414", 4 * p_scale, p_alpha)
    tlabel(panel.x + 10, panel.y + 16, 4, subtitles and "Subtitles" or "Audio tracks", 14, "\\b1")
    if layout.picker_max_offset > 0 then
        local range = string.format("%d–%d / %d", picker_offset + 1, picker_offset + count, #items)
        tlabel(panel.x + panel.w - 10, panel.y + 16, 6, range, 11, "\\1c&HA8A8A8&")
    end
    for index = 1, count do
        local item = items[picker_offset + index]
        local is_selected = item.id ~= nil and (item.id == selected or (item.id == "no" and not selected))
        local row = rect(panel.x + 5, panel.y + 30 + (index - 1) * row_height, panel.w - 10, row_height - 1)
        if picker then
            layout.picker_rows[index] = { box = row, item = item, property = property }
        end
        local focused = picker and item.id and (picker_focus == picker_offset + index
            or (not picker_focus and hit(row, x, y)))
        if focused then tooltip = item.original end
        if is_selected or focused then
            fill(tbox(row), is_selected and "202020" or "1A1A1A", 3 * p_scale, p_alpha)
        end
        local clip_box = rect(row.x + 8, row.y, row.w - 31, row.h)
        local name = item.title
        if not subtitles then name = fit_label(name, row.w - 31, 13) end
        local center = row.y + row.h / 2
        tlabel(row.x + 8, item.details and center - 7 or center, 4, escape_label(name), 13, nil, clip_box)
        if item.details then
            local details = fit_label(item.details, row.w - 31, 11)
            tlabel(row.x + 8, center + 8, 4, escape_label(details), 11, "\\1c&HBEBEBE&", clip_box)
        end
        if is_selected then tlabel(row.x + row.w - 8, row.y + row.h / 2, 6, "✓", 13) end
    end
    if subtitles then
        local row_y = panel.y + 33 + count * row_height
        local adj_idx = 0
        for index, setting in ipairs({
            { key = "brightness", text = string.format("Brightness %d%%", subtitle_brightness) },
            { key = "size", text = string.format("Size %d%%", math.floor(subtitle_size * 100 + 0.5)) },
        }) do
            local cy = row_y + (index - 1) * 30
            tlabel(panel.x + 10, cy + 12, 4, setting.text, 13)
            for i, delta in ipairs({ -1, 1 }) do
                adj_idx = adj_idx + 1
                local box = rect(panel.x + panel.w - 56 + (i - 1) * 26, cy, 24, 24)
                local hovered = picker and hit(box, x, y)
                local is_pressed = pressed == ("subtitle-adjust-" .. adj_idx)
                local b_target = is_pressed and 0.84 or (hovered and 1.07 or 1.0)
                local b_scale, b_anim = step_spring("sub_adj_" .. adj_idx, b_target, is_pressed and 520 or 420, is_pressed and 32 or 18, dt, 1)
                if b_anim then p_anim = true end
                fill(tbox(box, b_scale), hovered and "505050" or "303030", 3 * p_scale * b_scale, p_alpha)
                tlabel(box.x + 12, box.y + 12, 5, delta < 0 and "−" or "+", 15, nil, nil, b_scale)
                if picker then
                    layout.subtitle_adjustments[adj_idx] = { box = box, key = setting.key, delta = delta }
                end
            end
        end
    end
    if tooltip and p_opacity > 0.9 then
        local lines = {}
        local tooltip_width = math.min(390, viewport_width - 10)
        while tooltip ~= "" and #lines < math.floor((panel.y - 16) / 13) do
            local line, cutoff = fit_label(tooltip, tooltip_width - 16, 11)
            if cutoff < #tooltip then
                local wrap = tooltip:sub(1, cutoff + 1):match("^.*()%s")
                if wrap and wrap > 1 then cutoff = wrap - 1 end
                line = tooltip:sub(1, cutoff)
            end
            lines[#lines + 1] = escape_label(line)
            tooltip = tooltip:sub(cutoff + 1):gsub("^%s+", "")
        end
        local tooltip_height = 10 + 13 * #lines
        local box = rect(math.min(panel.x, viewport_width - tooltip_width - 5),
            panel.y - tooltip_height - 4, tooltip_width, tooltip_height)
        fill(box, "414141", 5)
        fill(rect(box.x + 1, box.y + 1, box.w - 2, box.h - 2), "141414", 4)
        for i, line in ipairs(lines) do label(box.x + 8, box.y + 13 * i - 1, 4, line, 11) end
    end
    return p_anim
end

local function display_scale()
    local s = mp.get_property_number("display-hidpi-scale", 1)
    if macos and s <= 1 then
        local w = mp.get_osd_size()
        if w and w >= 2560 then s = 2 end
    end
    return math.max(1, s)
end
local function caption_scale(width, height)
    return math.min(display_scale(), width / 160, height / 104)
end
local function controls_scale()
    return 1.25 * display_scale()
end

local function caption_target(width, x, y)
    if macos then return end -- AppKit owns the caption hit targets.
    if y < 0 or y >= title_height or x < 0 or x >= width then return end
    return captions[math.floor((x - width) / caption_width) + #captions + 1]
end

local function render_title_bar(width, height, fullscreen, idle)
    if not windows and not macos then return end
    if fullscreen or idle or width <= 0 or height <= 0 then
        if title_bar.data ~= "" or macos then
            title_bar:remove()
            title_bar.data = ""
            mp.disable_key_bindings("lumex-title-bar")
            mp.disable_key_bindings("lumex-video")
            caption_pressed = nil
        end
        return
    end
    if macos then
        -- Keep the video drag restriction, but leave all captions to AppKit.
        title_bar.data = ""
        mp.disable_key_bindings("lumex-title-bar")
        local factor = caption_scale(width, height)
        mp.set_mouse_area(0, 52 * factor, width, height, "lumex-video")
        mp.enable_key_bindings("lumex-video", "allow-hide-cursor")
        return
    end
    local mouse = mp.get_property_native("mouse-pos", {})
    local hovered = mouse.hover and mouse.y >= 0 and mouse.y < title_height
    frame = {}
    if hovered then
        path(0, 0, "000000", string.format("m 0 0 l %d 0 %d %d 0 %d",
            width, width, title_height, title_height), 190)
    end
    local active = hovered and caption_target(width, mouse.x, mouse.y)
    for index, name in ipairs(captions) do
        local box = rect(width - (#captions - index + 1) * caption_width, 0,
            caption_width, title_height)
        local center_x, center_y = box.x + box.w / 2, box.h / 2
        if active == name then fill(box, name == "close" and "2311C4" or "303030") end
        if name == "minimize" then
            path(center_x - 8, center_y - 1, "F3F3F3", "m 0 0 l 16 0 16 1.5 0 1.5")
        elseif name == "maximize" then
            local maximized = mp.get_property_bool("window-maximized")
            local square = "m 3 0 l 13 0 b 14.66 0 16 1.34 16 3 l 16 13"
                .. " b 16 14.66 14.66 16 13 16 l 3 16 b 1.34 16 0 14.66 0 13"
                .. " l 0 3 b 0 1.34 1.34 0 3 0"
                .. " m 3 1.5 b 2.17 1.5 1.5 2.17 1.5 3 l 1.5 13"
                .. " b 1.5 13.83 2.17 14.5 3 14.5 l 13 14.5 b 13.83 14.5 14.5 13.83 14.5 13"
                .. " l 14.5 3 b 14.5 2.17 13.83 1.5 13 1.5 l 3 1.5"
            if maximized then
                path(center_x - 6, center_y - 10, "F3F3F3",
                    "m 0 3 b 0 1.34 1.34 0 3 0 l 13 0 b 14.66 0 16 1.34 16 3"
                    .. " l 16 13 b 16 14.66 14.66 16 13 16 l 13 14.5"
                    .. " b 13.83 14.5 14.5 13.83 14.5 13 l 14.5 3"
                    .. " b 14.5 2.17 13.83 1.5 13 1.5 l 3 1.5 b 2.17 1.5 1.5 2.17 1.5 3")
            end
            path(center_x - (maximized and 10 or 8), center_y - (maximized and 6 or 8), "F3F3F3", square)
        else
            path(center_x - 8, center_y - 8, "F3F3F3",
                "m 0 1 l 1 0 16 15 15 16 m 15 0 l 16 1 1 16 0 15")
        end
    end
    local data = ui_colors(table.concat(frame, "\n"))
    if title_bar.res_x ~= width or title_bar.res_y ~= height or title_bar.data == "" then
        -- Leave the rest of the bar available for mpv's native window dragging.
        local buttons_left = math.max(0, width - #captions * caption_width)
        mp.set_mouse_area(buttons_left, 0, width, title_height, "lumex-title-bar")
        mp.enable_key_bindings("lumex-title-bar")
        -- This section blocks native dragging without binding any mouse buttons.
        mp.set_mouse_area(0, title_height, width, height, "lumex-video")
        mp.enable_key_bindings("lumex-video", "allow-hide-cursor")
    end
    if title_bar.data ~= data or title_bar.res_x ~= width or title_bar.res_y ~= height then
        title_bar.res_x, title_bar.res_y, title_bar.data = width, height, data
        title_bar:update()
    end
end

local sprite_path = mp.get_opt("lumex_sprite") or ""
local sprite_visible = false
local last_sprite_key
local function hide_sprite()
    if not sprite_visible then return end
    sprite_visible = false
    last_sprite_key = nil
    mp.commandv("overlay-remove", "1")
end

local function render()
    local width, height = mp.get_osd_size()
    local fullscreen = mp.get_property_bool("fullscreen")
    local idle = mp.get_property_bool("idle-active")
    render_title_bar(width, height, fullscreen, idle)
    if not visible or width <= 0 or height <= 0 or idle then
        hide_sprite()
        update_fade(0)
        if not layout then return end
        layout = nil
        for _, name in ipairs(areas) do set_area("lumex-" .. name) end
        set_area("lumex-picker")
        set_area("lumex-picker-scroll")
        mp.disable_key_bindings("lumex-audio-picker-keys")
        return
    end

    scale = controls_scale()
    local w, h = math.floor(width / scale), math.floor(height / scale)
    local inset = math.max(24, math.floor(w / 6))
    local ui_width = math.max(0, w - 2 * inset)
    local details = rect(inset, h - 114, ui_width, 94)
    local transport = rect((w - 162) / 2, h / 2 - 25, 162, 50)
    local top = 4 + (windows and not fullscreen and math.ceil(title_height / scale) or 0)
    if macos and not fullscreen then top = top + math.ceil(52 * caption_scale(width, height) / scale) end
    local volume_panel = rect(inset, top + 5, 148, 36)
    local window_width = 80
    local window = rect(inset + ui_width - window_width, top, window_width, 36)
    local move_areas = not layout or layout.width ~= width or layout.height ~= height
        or layout.fullscreen_mode ~= fullscreen or layout.ui_scale ~= scale
    layout = {
        width = width,
        height = height,
        fullscreen_mode = fullscreen,
        ui_scale = scale,
        seek = rect(details.x + 16, details.y + 58, details.w - 32, 18),
        audio = rect(details.x + details.w - 88, details.y + 28, 34, 30),
        subtitles = rect(details.x + details.w - 50, details.y + 28, 34, 30),
        back = rect(transport.x + 5, transport.y + 5, 44, 40),
        play = rect(transport.x + 52, transport.y + 5, 58, 40),
        forward = rect(transport.x + 113, transport.y + 5, 44, 40),
        volume = rect(volume_panel.x + 46, volume_panel.y + 5, 90, 26),
        mute = rect(volume_panel.x + 4, volume_panel.y + 4, 36, 28),
        fullscreen = fullscreen and not macos and rect(window.x + 2, window.y + 3, 36, 30) or nil,
        close = fullscreen and not macos and rect(window.x + 42, window.y + 3, 36, 30) or nil,
    }

    local mouse_x, mouse_y = mp.get_mouse_pos()
    local x, y = mouse_x / scale, mouse_y / scale
    local duration = mp.get_property_number("duration", 0)
    local position = mp.get_property_number("playback-time", 0)
    local seekable = duration > 0 and mp.get_property_bool("seekable")
    local fraction = duration > 0 and math.min(1, math.max(0, position / duration)) or 0
    if dragging and pressed == "seek" and seekable then
        fraction = slider_fraction(layout.seek, x)
        position = duration * fraction
    end

    local now = mp.get_time()
    local dt = anim_tick > 0 and math.min(now - anim_tick, 0.05) or 0
    anim_tick = now
    local any_anim = false

    local function btn_scale(name, allow_with_picker)
        local box = layout[name]
        if not box then return 1 end
        local is_pressed = pressed == name
        local is_hovered = (allow_with_picker or not picker) and not dragging and hit(box, x, y)
        local target = is_pressed and 0.84 or (is_hovered and 1.07 or 1.0)
        local s, active = step_spring("btn_" .. name, target, is_pressed and 520 or 400, is_pressed and 32 or 17, dt, 1)
        if active then any_anim = true end
        return s
    end

    local seek_hovered = seekable and not picker and ((dragging and pressed == "seek") or hit(layout.seek, x, y))
    local seek_dragging = dragging and pressed == "seek" and seekable
    local seek_hover_t, a1 = step_spring("seek_hover", seek_hovered and 1 or 0, 340, 24, dt, 0)
    local seek_drag_t, a2 = step_spring("seek_drag", seek_dragging and 1 or 0, 420, 24, dt, 0)
    if a1 or a2 then any_anim = true end

    local muted = mp.get_property_bool("mute")
    local volume = mp.get_property_number("volume", 0)
    local volume_fraction = 1 - math.sqrt(1 - math.min(1, volume / volume_limit()))
    local vol_target = muted and 0 or volume_fraction
    local vol_hovered = not picker and ((dragging and pressed == "volume") or hit(layout.volume, x, y))
    local vol_dragging = dragging and pressed == "volume"
    local vol_hover_t, a4 = step_spring("vol_hover", vol_hovered and 1 or 0, 340, 24, dt, 0)
    local vol_drag_t, a5 = step_spring("vol_drag", vol_dragging and 1 or 0, 420, 24, dt, 0)
    if a4 or a5 then any_anim = true end

    update_fade(1, width, height)
    frame = {}
    local title_clip = string.format("\\b1\\clip(%d,%d,%d,%d)",
        details.x + 14, details.y + 26, layout.audio.x - 8, details.y + 60)
    label(details.x + 14, layout.audio.y + layout.audio.h / 2, 4, title, 23, title_clip)
    button(layout.audio, "audio", btn_scale("audio", true))
    button(layout.subtitles, "subtitles", btn_scale("subtitles", true))
    slider(layout.seek, fraction, seekable, seek_style, seek_hover_t, seek_drag_t)
    if sprite_path ~= "" and seekable and x >= layout.seek.x and x <= layout.seek.x + layout.seek.w and y >= layout.seek.y and y <= layout.seek.y + layout.seek.h then
        local hover_frac = slider_fraction(layout.seek, x)
        local idx = math.min(199, math.max(0, math.floor(hover_frac * 200)))
        local tw, th = 480, 270
        local dw = math.floor(170 * scale + 0.5)
        local dh = math.floor(96 * scale + 0.5)
        local ox = math.floor(math.max(8, math.min(width - dw - 8, mouse_x - dw / 2)))
        local oy = math.floor(math.max(8, layout.seek.y * scale - dh - 12))
        local key = string.format("%d:%d:%d:%d:%d", idx, ox, oy, dw, dh)
        if key ~= last_sprite_key then
            local _, err = mp.command_native({
                name = "overlay-add",
                id = 1,
                x = ox,
                y = oy,
                file = sprite_path,
                offset = math.floor(idx * tw * th * 4),
                fmt = "bgra",
                w = tw,
                h = th,
                stride = tw * 4,
                dw = dw,
                dh = dh
            })
            if not err then
                sprite_visible = true
                last_sprite_key = key
            else
                hide_sprite()
            end
        end
    else
        hide_sprite()
    end
    local remaining = math.max(0, duration - position)
    label(layout.seek.x, details.y + 81, 4, clock(position), 12)
    label(layout.seek.x + layout.seek.w, details.y + 81, 6, duration > 0 and ("-" .. clock(remaining)) or "--:--", 12)

    transport_icon(layout.back, "back", btn_scale("back"))
    transport_icon(layout.play, mp.get_property_bool("pause") and "play" or "pause", btn_scale("play"))
    transport_icon(layout.forward, "forward", btn_scale("forward"))

    volume_button(layout.mute, muted, volume_fraction, btn_scale("mute"))
    slider(layout.volume, vol_target, true, volume_style, vol_hover_t, vol_drag_t)

    if layout.fullscreen then
        button(layout.fullscreen, "restore", btn_scale("fullscreen"))
        button(layout.close, "close", btn_scale("close"))
    end
    if draw_picker(x, y, w, dt) then any_anim = true end

    if any_anim then
        wake_anim()
    elseif anim_active then
        anim_active = false
        if anim_timer then anim_timer:kill() end
    end

    controls_data = table.concat(frame, "\n")
    if overlay.res_x ~= w or overlay.res_y ~= h then
        overlay.res_x, overlay.res_y = w, h
        overlay.data = ""
    end
    draw_controls(eased_fade())
    if move_areas then
        set_area("lumex-volume", volume_panel)
        set_area("lumex-window", fullscreen and not macos and window or nil)
        set_area("lumex-transport", transport)
        set_area("lumex-details", details)
    end
    if picker then
        set_area("lumex-picker", rect(0, 0, w, h))
        set_area("lumex-picker-scroll", layout.picker_panel)
    else
        set_area("lumex-picker")
        set_area("lumex-picker-scroll")
    end
    if picker == "audio" then
        mp.enable_key_bindings("lumex-audio-picker-keys")
    else
        mp.disable_key_bindings("lumex-audio-picker-keys")
    end
end

anim_timer = mp.add_periodic_timer(1 / 60, function()
    if not visible then
        anim_active = false
        anim_timer:kill()
        return
    end
    render()
end)
anim_timer:kill()

local function hide()
    mp.set_property("cursor-autohide", "always")
    visible = false
    dragging = false
    pressed = nil
    picker = nil
    picker_focus = nil
    reset_animations()
    render()
end

local function hide_immediately()
    fade_timer:kill()
    fade_amount, fade_target = 0, 0
    draw_fade(0, 0, 0)
    draw_controls(0)
    hide()
end

local hide_timer = mp.add_timeout(0.83, function()
    if not pressed and not picker then hide() end
end)
hide_timer:kill()

local function show()
    mp.set_property("cursor-autohide", "no")
    visible = true
    if dragging and pressed == "volume" and layout then
        local x = mp.get_mouse_pos()
        set_volume(x / scale)
    end
    hide_timer:kill()
    hide_timer:resume()
    render()
end

local actions = {
    play = { "cycle", "pause" },
    back = { "seek", "-10", "relative", "exact" },
    forward = { "seek", "10", "relative", "exact" },
    mute = { "cycle", "mute" },
    fullscreen = { "cycle", "fullscreen" },
    close = { "quit" },
}
local unpack_args = table.unpack or unpack

local function target()
    if not layout then return end
    local x, y = mp.get_mouse_pos()
    x, y = x / scale, y / scale
    for _, name in ipairs({ "audio", "subtitles" }) do
        if hit(layout[name], x, y) then return name end
    end
    if picker then
        for index, adjustment in ipairs(layout.subtitle_adjustments or {}) do
            if hit(adjustment.box, x, y) then return "subtitle-adjust-" .. index end
        end
        for index, row in ipairs(layout.picker_rows or {}) do
            if hit(row.box, x, y) then return index end
        end
        if hit(layout.picker_panel, x, y) then return end
        return "dismiss"
    end
    if hit(layout.seek, x, y) then return "seek" end
    if hit(layout.volume, x, y) then return "volume" end
    for name in pairs(actions) do
        if hit(layout[name], x, y) then return name end
    end
end

local function press()
    pressed = target()
    dragging = pressed == "volume" or (pressed == "seek" and mp.get_property_bool("seekable")
        and mp.get_property_number("duration", 0) > 0)
    show()
end

local function release()
    if dragging and layout and pressed == "seek" then
        local x = mp.get_mouse_pos()
        mp.commandv("seek", slider_fraction(layout.seek, x / scale) * 100, "absolute-percent", "exact")
    elseif pressed and pressed == target() then
        if pressed == "audio" or pressed == "subtitles" then
            if picker == pressed then picker = nil else picker = pressed end
            picker_offset = 0
            picker_focus = nil
        elseif type(pressed) == "string" and pressed:match("^subtitle%-adjust%-%d+$") then
            local adjustment = layout.subtitle_adjustments[tonumber(pressed:match("%d+$"))]
            if adjustment.key == "brightness" then
                subtitle_brightness = clamp(subtitle_brightness + adjustment.delta * 10, 10, 500)
            else
                subtitle_size = clamp(subtitle_size + adjustment.delta * 0.1, 0.5, 2)
            end
            apply_subtitle_settings()
            save_subtitle_settings()
        elseif type(pressed) == "number" then
            local row = layout.picker_rows[pressed]
            if row.item.id then
                mp.set_property(row.property, tostring(row.item.id))
                if row.property == "sid" and row.item.id ~= "no" then
                    -- An explicit selection must show subtitles, including
                    -- after mpv's visibility shortcut was used to hide them.
                    mp.set_property_bool("sub-visibility", true)
                    -- Embedded cues can begin before the paused video frame.
                    -- Re-read at the same position instead of waiting for the
                    -- next cue or requiring the user to rewind manually.
                    if not row.item.external and mp.get_property_bool("pause")
                        and mp.get_property_bool("seekable") then
                        mp.commandv("seek", "0", "relative+exact")
                    end
                end
                picker = nil
                picker_focus = nil
            end
        elseif pressed == "dismiss" then
            picker = nil
            picker_focus = nil
        elseif actions[pressed] then
            mp.commandv(unpack_args(actions[pressed]))
        end
    end
    pressed, dragging = nil, false
    show()
end

local function focus_audio_track(step)
    if picker ~= "audio" or not layout then return end
    local items = layout.picker_items
    if not items[1].id then return end
    if not picker_focus then
        local selected = mp.get_property_number("aid")
        for i, item in ipairs(items) do
            if item.id == selected then
                picker_focus = i
                break
            end
        end
    end
    picker_focus = math.max(1, math.min(#items, (picker_focus or 1 - step) + step))
    local visible_rows = #layout.picker_rows
    picker_offset = math.max(picker_focus - visible_rows, math.min(picker_offset, picker_focus - 1))
    render()
end

local clicks = {
    { "MBTN_LEFT", release, press },
    { "MBTN_LEFT_DBL", "ignore" },
}
local function hovered_caption()
    local width = mp.get_osd_size()
    local x, y = mp.get_mouse_pos()
    return caption_target(width, x, y)
end

mp.set_key_bindings({
    { "MBTN_LEFT", function()
        local name = caption_pressed
        caption_pressed = nil
        if not name or name ~= hovered_caption() then return end
        if name == "minimize" then
            mp.set_property_bool("window-minimized", true)
        elseif name == "maximize" then
            mp.commandv("cycle", macos and "fullscreen" or "window-maximized")
        else
            mp.commandv(unpack_args(actions[name]))
        end
    end, function()
        caption_pressed = hovered_caption()
    end },
    { "MBTN_LEFT_DBL", "ignore" },
}, "lumex-title-bar", "force")
for _, name in ipairs(areas) do mp.set_key_bindings(clicks, "lumex-" .. name, "force") end
mp.set_key_bindings({
    clicks[1],
    clicks[2],
    { "ESC", function() picker, picker_focus = nil, nil; show() end },
}, "lumex-picker", "force")
mp.set_key_bindings({
    { "WHEEL_UP", function() picker_focus = nil; picker_offset = picker_offset - 1; render() end },
    { "WHEEL_DOWN", function() picker_focus = nil; picker_offset = picker_offset + 1; render() end },
}, "lumex-picker-scroll", "force")
mp.set_key_bindings({
    { "UP", function() focus_audio_track(-1) end },
    { "DOWN", function() focus_audio_track(1) end },
    { "ENTER", function()
        local item = picker == "audio" and layout and layout.picker_items[picker_focus]
        if not item or not item.id then return end
        mp.set_property("aid", tostring(item.id))
        picker, picker_focus = nil, nil
        show()
    end },
}, "lumex-audio-picker-keys", "force")
mp.set_key_bindings({
    { "MOUSE_MOVE", function() picker_focus = nil; show() end },
    { "MOUSE_LEAVE", hide },
}, "lumex-motion", "force")
mp.set_key_bindings({}, "lumex-video", "force")
mp.enable_key_bindings("lumex-motion", "allow-hide-cursor+allow-vo-dragging")

for _, property in ipairs({ "display-hidpi-scale", "focused", "fullscreen", "window-maximized", "pause", "mute", "volume",
    "duration", "seekable", "idle-active", "aid", "sid" }) do
    mp.observe_property(property, "native", render)
end
local last_osd_width, last_osd_height = 0, 0
mp.observe_property("osd-dimensions", "native", function(_, dims)
    local w = dims and dims.w or 0
    local h = dims and dims.h or 0
    if last_osd_width > 0 and last_osd_height > 0 and (w ~= last_osd_width or h ~= last_osd_height) then
        hide_immediately()
    end
    last_osd_width, last_osd_height = w, h
    render()
end)
mp.observe_property("track-list", "native", function()
    audio_items = nil
    render()
end)
mp.observe_property("media-title", "string", function(_, value)
    title = escape_label(value or "")
    render()
end)

local last_tick = 0
mp.observe_property("playback-time", "number", function()
    if not visible or dragging then return end
    local now = mp.get_time()
    if now - last_tick < 0.1 then return end
    last_tick = now
    render()
end)
mp.register_event("file-loaded", function()
    audio_items = nil
    show()
end)
mp.register_event("end-file", hide)
mp.register_script_message("lumex-sprite", function(next_path)
    hide_sprite()
    sprite_path = next_path or ""
    if visible then render() end
end)

mp.observe_property("video-params/gamma", "string", function()
    apply_subtitle_settings()
    overlay.data = ""
    render()
end)

if windows then
    mp.observe_property("video-target-params/gamma", "string", render)
end

-- Command-Q quits the host; caption close continues to close only playback.
if macos then
    mp.add_forced_key_binding("Meta+q", "lumex-quit-app", function()
        mp.commandv("script-message", "lumex-quit-app")
    end)
end

-- Shift+I toggles a readable live playback inspector.
local inspector = mp.create_osd_overlay("ass-events")
inspector.z = 5
local inspector_visible = false
local function info_value(name, suffix, decimals)
    local value = mp.get_property(name)
    if not value or value == "" then return "—" end
    if decimals then
        local number = tonumber(value)
        if not number then return "—" end
        value = string.format("%." .. decimals .. "f", number)
    end
    return value .. (suffix or "")
end
local function draw_inspector()
    if not inspector_visible then return end
    local width, height = mp.get_osd_size()
    if not width or width <= 0 or height <= 0 then return end
    local factor = math.min(height / 790, width / 870)
    local w, h = width / factor, height / factor
    local x, y, card_w = w - 826, 64, 798
    local column_x, column_w = x, 388
    local previous_frame = frame
    frame = {}
    -- Use the same neutral surfaces and drawing primitives as the track pickers.
    fill(rect(x, y, card_w, 654), "292929", 14)
    fill(rect(x + 1, y + 1, card_w - 2, 652), "0E0E0E", 13)
    label(x + 22, y + 31, 4, "Playback info", 20, "\\b1")
    fill(rect(x + card_w - 90, y + 18, 68, 26), "202020", 7)
    label(x + card_w - 56, y + 31, 5, "Shift + I", 12, "\\1c&HA8A8A8&")
    local row_y = y + 69
    local function section(name)
        label(column_x + 22, row_y, 4, name, 13, "\\b1\\1c&H808080&")
        row_y = row_y + 29
    end
    local function row(name, value)
        label(column_x + 22, row_y, 4, name, 15, "\\1c&HA8A8A8&")
        label(column_x + column_w - 22, row_y, 6, escape_label(fit_label(value, 185, 15)), 15)
        row_y = row_y + 29
    end
    local function divider()
        fill(rect(column_x + 22, row_y + 1, column_w - 44, 1), "202020")
        row_y = row_y + 26
    end
    local function scaled(property, divisor, suffix, precision)
        local value = mp.get_property_number(property)
        if not value then return "—" end
        return string.format("%." .. (precision or 1) .. "f", value / divisor) .. suffix
    end
    local source_gamma = mp.get_property("video-params/gamma")
    local dv = mp.get_property_number("current-tracks/video/dolby-vision-profile")
    local source_format = "—"
    if dv and dv > 0 then source_format = "Dolby Vision P" .. dv
    elseif source_gamma == "pq" then source_format = "HDR (PQ)"
    elseif source_gamma == "hlg" then source_format = "HLG"
    elseif source_gamma then source_format = "SDR" end
    section("Video")
    row("Codec", info_value("video-format"))
    row("Resolution", info_value("video-params/w") .. " × " .. info_value("video-params/h"))
    row("Frame rate", info_value("container-fps", " fps", 2))
    row("Video bitrate", scaled("video-bitrate", 1000000, " Mbps"))
    row("Pixel format / depth", info_value("video-params/pixelformat"))
    row("Hardware decoder", info_value("hwdec-current"))
    divider()
    section("HDR & output")
    row("Source format", source_format)
    row("Source primaries", info_value("video-params/primaries"))
    row("Source transfer", info_value("video-params/gamma"))
    row("Output primaries", info_value("video-target-params/primaries"))
    row("Output transfer", info_value("video-target-params/gamma"))
    row("Tone-map setting", info_value("tone-mapping"))
    row("Source MaxCLL", info_value("video-params/max-cll", " nits", 0))
    row("Source MaxFALL", info_value("video-params/max-fall", " nits", 0))
    row("Output peak", info_value("video-target-params/max-luma", " nits", 0))
    column_x = x + 410
    row_y = y + 69
    fill(rect(x + 399, y + 64, 1, 551), "202020")
    section("Audio")
    row("Codec", info_value("audio-codec-name"))
    row("Channels", info_value("audio-params/hr-channels"))
    row("Sample rate", info_value("audio-params/samplerate", " Hz"))
    row("Audio bitrate", scaled("audio-bitrate", 1000, " kbps", 0))
    row("Language", info_value("current-tracks/audio/lang"))
    row("Output channels", info_value("audio-out-params/hr-channels"))
    divider()
    section("Streaming")
    row("Player buffer", info_value("demuxer-cache-duration", " s", 1))
    row("Player cached data", scaled("demuxer-cache-state/total-bytes", 1048576, " MiB"))
    row("Player read speed", scaled("demuxer-cache-state/raw-input-rate", 1048576, " MiB/s"))
    row("Buffering", info_value("paused-for-cache"))
    divider()
    section("Playback health")
    row("Dropped frames", info_value("frame-drop-count"))
    row("Decoder drops", info_value("decoder-frame-drop-count"))
    row("A/V sync", info_value("avsync", " s", 3))
    row("Display refresh", info_value("display-fps", " Hz", 2))
    label(x + 22, y + 632, 4, "Live player statistics · — means unavailable", 12, "\\1c&H808080&")
    inspector.res_x, inspector.res_y = w, h
    inspector.data = ui_colors(table.concat(frame, "\n"))
    frame = previous_frame
    inspector:update()
end
local inspector_timer = mp.add_periodic_timer(0.5, draw_inspector)
inspector_timer:kill()
mp.add_forced_key_binding("I", "lumex-playback-info", function()
    inspector_visible = not inspector_visible
    if inspector_visible then
        draw_inspector()
        inspector_timer:resume()
    else
        inspector_timer:kill()
        inspector:remove()
    end
end)
mp.observe_property("osd-dimensions", "native", draw_inspector)
mp.register_event("file-loaded", draw_inspector)

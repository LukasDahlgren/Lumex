-- Run from app/: luajit tests/mac-window-controls.lua
local overlays, bindings, observers, enabled = {}, {}, {}, {}
local fullscreen, idle, x = false, false, 22
local command, minimized
local y = 26
local width, height = 1280, 720
local mouse_areas, section_flags = {}, {}
local now, periodic = 0, {}
local events, props = {}, { ["sub-hdr-peak"]=65, ["image-subs-hdr-peak"]=65, ["sub-color"]="#FFC7C7C7", ["sub-scale"]=1, ["video-params/gamma"]="pq" }
package.loaded["mp.utils"] = { parse_json=function() return {} end }
local noop = function() end
local mp = setmetatable({
 create_osd_overlay = function()
  local o = {data='', update=noop, remove=noop}; overlays[#overlays+1]=o; return o
 end,
 get_property = function(n) return n == 'platform' and 'darwin' or props[n] or '' end,
 get_property_bool = function(n) return n == 'fullscreen' and fullscreen or n == 'idle-active' and idle or false end,
 get_property_number = function(n, d) return type(props[n]) == 'number' and props[n] or d or 0 end,
 get_property_native = function(n, d) return props[n] or d or {} end,
 get_osd_size = function() return width,height end,
 get_mouse_pos = function() return x,y end,
 set_mouse_area = function(x0,y0,x1,y1,n) mouse_areas[n]={x0,y0,x1,y1} end,
 set_key_bindings = function(k,n) bindings[n]=k end,
 enable_key_bindings = function(n,flags) enabled[n]=true; section_flags[n]=flags end,
 disable_key_bindings = function(n) enabled[n]=false end,
 observe_property = function(n,_,cb) observers[n]=cb end,
 commandv = function(...) command=table.concat({...},':') end,
 set_property = function(n,v) props[n]=v end,
 set_property_number = function(n,v) props[n]=v end,
 register_event = function(n,cb) events[n]=cb end,
 set_property_bool = function(n,v) minimized=n=='window-minimized' and v; props[n]=v end,
 add_timeout = function() return {kill=noop,resume=noop} end,
 get_time = function() return now end,
 add_periodic_timer = function(_, callback) periodic[#periodic+1]=callback; return {kill=noop,resume=noop} end,
}, {__index=function() return noop end})
package.loaded.mp=mp
dofile('src/mpv/gwatch-controls.lua')
assert(props['sub-hdr-peak']==1000, 'reserve HDR headroom for subtitles')
assert(props['sub-color']=='#FF7C7C7C', '100% subtitles reach 203 nits despite old dim configuration')
assert(props['image-subs-hdr-peak']==203)
observers.fullscreen()
assert(overlays[3].data=='', 'macOS captions are drawn by AppKit')
assert(not enabled['gwatch-title-bar'], 'Lua must not intercept native caption clicks')
fullscreen=true; observers.fullscreen()
assert(overlays[3].data=='' and not enabled['gwatch-video'])
assert(not enabled['gwatch-window'], 'macOS fullscreen hides overlay window buttons')
fullscreen=false; observers.fullscreen()
assert(overlays[3].data=='' and enabled['gwatch-video'])
idle=true; observers['idle-active']()
assert(overlays[3].data=='' and not enabled['gwatch-video'])
print('Native Mac window controls passed')

-- Open the subtitle picker and operate its independent brightness/size buttons.
idle=false
props['video-params/gamma']='bt.1886'
observers['video-params/gamma']()
assert(props['sub-color']=='#FFFFFFFF', 'SDR default reaches white')
events['file-loaded']()
assert(props["cursor-autohide"]=="no", "showing controls restores the cursor")
local function ui_click(px, py)
 x,y=px,py
 bindings['gwatch-details'][1][3]()
 bindings['gwatch-details'][1][2]()
end
local scale=height/overlays[1].res_y
local w,h=overlays[1].res_x,overlays[1].res_y
local inset=math.floor(w/6)
local sub_x,sub_y=w-inset-33,h-71
local panel_x=w-inset-116
local plus_x,minus_x=panel_x+150,panel_x+128
local brightness_y,size_y=h-141,h-115
ui_click(sub_x*scale,sub_y*scale)
ui_click(plus_x*scale,brightness_y*scale)
assert(props['sub-color']=='#FFFFFFFF', 'SDR brightness clips at display white')
assert(math.abs(props['image-subs-hdr-peak']-223.3)<0.001)
assert(props['sub-hdr-peak']==1000, 'subtitle brightness never dims UI')
ui_click(plus_x*scale,size_y*scale)
assert(math.abs(props['sub-scale']-1.1)<0.001, 'size changes independently')
assert(props['sub-hdr-peak']==1000)
print('Independent subtitle controls passed')
for _ = 1, 60 do ui_click(plus_x*scale,brightness_y*scale) end
assert(props['image-subs-hdr-peak']==1000, 'maximum reaches 1000 nits')
for _ = 1, 60 do ui_click(minus_x*scale,brightness_y*scale) end
assert(math.abs(props['image-subs-hdr-peak']-20.3)<0.001, 'minimum is 10% of standard white')
for _ = 1, 25 do ui_click(minus_x*scale,size_y*scale) end
assert(props['sub-scale']==0.5, 'size clamps at 50%')
for _ = 1, 25 do ui_click(plus_x*scale,size_y*scale) end
assert(props['sub-scale']==2, 'size clamps at 200%')
assert(props['sub-hdr-peak']==1000, 'UI remains independent at subtitle limits')

-- At HDR maximum, text reaches the reserved peak while UI colors stay fixed.
props['video-params/gamma']='pq'
observers['video-params/gamma']()
local function ui_foreground()
 now=now+1; periodic[1]() -- Advance the real control fade before checking colors.
 for color in overlays[1].data:gmatch('\\1c&H(%x+)&') do
  if color ~= '000000' then return color end
 end
end
local ui_color = ui_foreground()
assert(ui_color, 'transport UI has a color')
for _ = 1, 60 do ui_click(plus_x*scale,brightness_y*scale) end
assert(props['sub-color']=='#FFFFFFFF', 'HDR max text reaches 1000 nits')
assert(props['image-subs-hdr-peak']==1000, 'HDR max bitmap reaches 1000 nits')
assert(ui_foreground()==ui_color, 'UI colors unchanged by subtitle brightness')
props['video-params/gamma']='bt.1886'; observers['video-params/gamma']()
assert(ui_foreground()~=ui_color, 'HDR UI compensation is removed for SDR')
print('HDR brightness range passed')

-- Drag-blocking remains active when controls hide and scales with DPI.
props['display-hidpi-scale']=1
observers['display-hidpi-scale']()
assert(mouse_areas['gwatch-video'][2]==52)
assert(mouse_areas['gwatch-video'][4]==height)
assert(section_flags['gwatch-video']=='allow-hide-cursor')
assert(not section_flags['gwatch-video']:find('allow-vo-dragging'))
local ordinary_scale=height/overlays[1].res_y
assert(ordinary_scale>=1.25, 'readable minimum size at ordinary DPI')
assert(overlays[3].data=='', 'no duplicate drawn captions')
props['display-hidpi-scale']=2
observers['display-hidpi-scale']()
assert(height/overlays[1].res_y>ordinary_scale, 'controls grow for Retina')
assert(mouse_areas['gwatch-video'][2]==104, 'drag strip scales with DPI')
assert(not enabled['gwatch-title-bar'], 'native hit targets remain owned by AppKit at Retina DPI')
width,height=2560,1440
observers['osd-dimensions']()
assert(math.abs(height/overlays[1].res_y-2.5)<.01, 'Retina minimum uses logical pixels')
assert(mouse_areas['gwatch-video'][3]==width and mouse_areas['gwatch-video'][4]==height)
events['end-file']()
assert(props["cursor-autohide"]=="always", "hidden controls hide the cursor")
assert(enabled['gwatch-video'], 'hiding controls keeps drag restriction')
fullscreen=true; observers.fullscreen()
assert(not enabled['gwatch-video'], 'fullscreen removes window drag section')
fullscreen=false; observers.fullscreen()
width,height=640,360
observers['osd-dimensions']()
events['file-loaded']()
assert(overlays[1].res_x>=729 and overlays[1].res_y>=450, 'small windows keep controls within layout bounds')
print('Responsive sizing and top-only dragging passed')

props.focused=true
-- AppKit owns both active and inactive traffic lights.
local original_bool=mp.get_property_bool
mp.get_property_bool=function(n) if n=='focused' then return props.focused end return original_bool(n) end
observers.focused()
local active_buttons=overlays[3].data
props.focused=false; observers.focused()
assert(overlays[3].data=='' and active_buttons=='', 'focus styling remains owned by AppKit')
print('Native caption ownership and focus passed')

-- Selecting a paused embedded track enables visibility and refreshes cue data.
width,height=1280,720
props['display-hidpi-scale']=1
props['track-list']={{id=1,type='sub',title='English',external=false},{id=2,type='sub',title='External',external=true}}
local prior_bool=mp.get_property_bool
mp.get_property_bool=function(n) if n=='pause' or n=='seekable' then return true end return prior_bool(n) end
events['file-loaded']()
local function pick_subtitle(row)
 local sc=height/overlays[1].res_y
 local vw,vh=overlays[1].res_x,overlays[1].res_y
 local inset=math.floor(vw/6)
 ui_click((vw-inset-33)*sc,(vh-71)*sc)
 local panel_x=vw-inset-116
 local panel_y=vh-86-(31+3*23+58)-5
 ui_click((panel_x+40)*sc,(panel_y+26+(row-1)*23+11)*sc)
end
props['sub-visibility']=false;command=nil
pick_subtitle(2)
assert(props.sid=='1' and props['sub-visibility']==true)
assert(command=='seek:0:relative+exact', 'paused embedded selection refreshes same position')
command=nil;pick_subtitle(3)
assert(props.sid=='2' and command==nil, 'external subtitles do not trigger a seek')
command=nil;pick_subtitle(1)
assert(props.sid=='no' and command==nil, 'Off stays disabled without seeking')
print('Subtitle selection visibility and paused-cue refresh passed')

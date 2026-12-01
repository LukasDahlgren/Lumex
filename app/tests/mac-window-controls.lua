-- Run from app/: luajit tests/mac-window-controls.lua
local overlays, bindings, observers, enabled = {}, {}, {}, {}
local fullscreen, idle, x = false, false, 18
local command, minimized
local noop = function() end
local mp = setmetatable({
 create_osd_overlay = function()
  local o = {data='', update=noop, remove=noop}; overlays[#overlays+1]=o; return o
 end,
 get_property = function(n) return n == 'platform' and 'darwin' or '' end,
 get_property_bool = function(n) return n == 'fullscreen' and fullscreen or n == 'idle-active' and idle or false end,
 get_property_number = function(_, d) return d or 0 end,
 get_property_native = function(_, d) return d or {} end,
 get_osd_size = function() return 1280,720 end,
 get_mouse_pos = function() return x,18 end,
 set_key_bindings = function(k,n) bindings[n]=k end,
 enable_key_bindings = function(n) enabled[n]=true end,
 disable_key_bindings = function(n) enabled[n]=false end,
 observe_property = function(n,_,cb) observers[n]=cb end,
 commandv = function(...) command=table.concat({...},':') end,
 set_property_bool = function(n,v) minimized=n=='window-minimized' and v end,
 add_timeout = function() return {kill=noop,resume=noop} end,
 add_periodic_timer = function() return {kill=noop,resume=noop} end,
}, {__index=function() return noop end})
package.loaded.mp=mp
dofile('src/mpv/gwatch-controls.lua')
observers.fullscreen()
assert(overlays[3].data~='', 'buttons visible while controls hidden')
local function click(at)
 x=at; bindings['gwatch-title-bar'][1][3](); bindings['gwatch-title-bar'][1][2]()
end
click(18); assert(command=='quit')
click(38); assert(minimized)
click(58); assert(command=='cycle:fullscreen')
fullscreen=true; observers.fullscreen()
assert(overlays[3].data=='' and not enabled['gwatch-title-bar'])
fullscreen=false; observers.fullscreen()
assert(overlays[3].data~='' and enabled['gwatch-title-bar'])
idle=true; observers['idle-active']()
assert(overlays[3].data=='' and not enabled['gwatch-title-bar'])
print('Mac window controls passed')

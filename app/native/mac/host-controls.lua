-- Adapt only host-owned window state; execute the production UI unchanged.
local mp = require 'mp'
local script = require 'mp.options'
local options = { controls = '' }
script.read_options(options, 'gwatch-host')
local get_number, get_bool, observe = mp.get_property_number, mp.get_property_bool, mp.observe_property
local set_bool = mp.set_property_bool
local set_property = mp.set_property
mp.set_property = function(name, value)
    if name == "cursor-autohide" then
        mp.commandv("script-message", "gwatch-host-cursor", value)
        return
    end
    return set_property(name, value)
end
mp.get_property_number = function(name, default)
    if name == 'display-hidpi-scale' then
        local value = get_number('user-data/gwatch-host/scale', default or 1)
        return tonumber(value) or default or 1
    end
    return get_number(name, default)
end
mp.get_property_bool = function(name, default)
    if name == 'focused' then
        local value = get_bool('user-data/gwatch-host/focused', default)
        return value
    end
    return get_bool(name, default)
end
mp.observe_property = function(name, format, callback)
    local property = name == 'display-hidpi-scale' and 'user-data/gwatch-host/scale'
        or name == 'focused' and 'user-data/gwatch-host/focused' or name
    return observe(property, format, function(_, value) callback(name, value) end)
end
mp.set_property_bool = function(name, value)
    if name == 'window-minimized' then
        mp.commandv('script-message', 'gwatch-host-window', value and 'minimize' or 'restore')
        return
    end
    return set_bool(name, value)
end
dofile(options.controls)
mp.commandv('script-message', 'gwatch-host-ready')

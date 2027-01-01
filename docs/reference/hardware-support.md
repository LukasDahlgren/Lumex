# Hardware support

What Lumex needs from the computer, the display, and the devices that watch. Playing an original file does not convert the video. Conversion, custom downloads, Local AI, and a few platform features do.

The short user table is in the [README](../../README.md#supported-hardware). This page is the full list.

## How to read the tables

| Cell | Meaning |
| --- | --- |
| **Yes** | Works on that computer. |
| **Hardware** | Uses that computer's video hardware. |
| **CPU** | Works on the processor. Can be slow, especially for 4K. |
| **Slow** | Works, and is slower without a GPU. |
| **No** | Unavailable. |
| **Other PC** | Can run on another computer on the home network or Tailscale. |
| **Needs …** | Extra hardware besides the computer itself. |

**Supported computers today:** Windows x64, and Macs with Apple silicon. Intel Macs and Windows ARM have no build.

**Conversion hardware today:** an NVIDIA card with HEVC encoding on Windows, or VideoToolbox on Apple silicon. Other computers play and share the original. **Processor only** is the opt-in for slow conversion.

On supported hardware, CPU decode in front of a hardware encoder is fine. If the GPU path cannot take the movie, Lumex shares the original. DVD-size video can still burn in picture subtitles.

## Computers Lumex runs on

| | Apple silicon Mac | NVIDIA Windows | AMD / Intel Windows | Windows, no supported encoder | Intel Mac | Windows ARM |
| --- | --- | --- | --- | --- | --- | --- |
| Install and run Lumex | Yes | Yes | Yes | Yes | No | No |
| Native player | Yes | Yes | Yes | Yes | No | No |
| Local files | Yes | Yes | Yes | Yes | No | No |
| Cloud library (`rclone`) | Yes, rclone bundled as Lumex Drive | Yes, install rclone | Yes, install rclone | Yes, install rclone | No | No |
| Clean container, upload, original download | Yes | Yes | Yes | Yes | No | No |
| Sandboxed media workers | Seatbelt | AppContainer | AppContainer | AppContainer | No | No |
| Updates | DMG / ZIP | Installer, portable, Store | Same | Same | No | No |

Windows builds are x64 only. Packaged Lumex binaries are checked for CET; shadow stacks themselves need a recent Intel or AMD CPU (about 11th-gen Intel or Zen 3 and later).

## Playback on this computer

Local playback uses the native player (`hwdec=auto-safe`). Hardware decode here is the player's GPU path (D3D11 on Windows, VideoToolbox on Mac). That is separate from conversion hardware: an AMD or Intel Windows PC can still hardware-decode a movie it plays.

| | Apple silicon Mac | NVIDIA Windows | AMD / Intel Windows | Windows, no supported encoder |
| --- | --- | --- | --- | --- |
| Play original 4K / HDR | Yes | Yes | Yes | Yes |
| Player hardware decode | VideoToolbox | D3D11, any working GPU | D3D11, any working GPU | D3D11 if a GPU can decode; otherwise CPU |
| Player AV1 decode | VideoToolbox on Macs that have AV1 decode (M3 and later), else `dav1d` | GPU decode if the card supports AV1, else `dav1d` | Same as NVIDIA Windows | `dav1d` |
| H.264 and HEVC decode in workers | VideoToolbox when eligible | NVDEC when eligible, else CPU | CPU | CPU |
| AV1 decode in workers | CPU (`dav1d`) | CPU (`dav1d`) | CPU (`dav1d`) | CPU (`dav1d`) |
| HDR playback | Needs an HDR display | Needs an HDR display | Needs an HDR display | Player can tone-map if HDR is unavailable |
| Dolby Vision | Keeps metadata for profiles 5, 7 and 8 | Profile 5 keeps metadata; 7 and 8 play as the HDR10 base layer | Same as NVIDIA Windows | Same as NVIDIA Windows |
| HDR / SDR display prompt | Yes | Yes, and Lumex can turn Windows HDR on or off | Same | Same |
| Audio devices, media keys | Yes, including AirPods handoff | Yes | Yes | Yes |
| Playback buffers | RAM, sized from installed memory | Same | Same | Same |

Worker hardware decode for conversion and sharing only covers H.264 and HEVC 4:2:0, even sizes, and (on Mac) limited-range colour. AV1, VP9 and other codecs decode on the CPU in those workers.

## Conversion on this computer

Browser streaming and TVs convert when the viewer asks for a lower quality, the browser cannot play the source codec, or a TV needs a compatible stream. Custom downloads always convert, and they need hardware.

| | Apple silicon Mac | NVIDIA Windows | AMD / Intel Windows | Windows, no supported encoder |
| --- | --- | --- | --- | --- |
| Fast HEVC encode | VideoToolbox | NVENC, including Main10 for HDR | Original only | Original only |
| Browser streaming, HEVC | Hardware | Hardware | Original only | Original only |
| Browser streaming, H.264 fallback | CPU (`libx264`) | NVENC (`h264_nvenc`), else CPU | CPU only from SDR up to 1080p | Same |
| TVs (DLNA) conversion | Hardware for HEVC | Hardware | Original only | Original only |
| Hardware decode while converting | VideoToolbox when eligible | NVDEC when eligible, else CPU | No conversion | No conversion |
| Zero-copy decode and encode | VideoToolbox surfaces | NVDEC + NVENC when no CPU filter is needed | No | No |
| GPU resize | `scale_vt` on eligible VideoToolbox paths, including live sharing and 1080p downloads | `scale_cuda` when the JIT cache is warm | No | No |
| HDR to SDR for H.264 browser streams | CPU filters | CPU filters, then NVENC or CPU encode | Refused for HDR sources | Refused for HDR sources |
| Custom bitrate downloads | Hardware required | Hardware required | No | No |
| Custom download decode | VideoToolbox on eligible 1080p downscales, else CPU | NVDEC on eligible cloud H.264/HEVC; local files decode on the CPU | No | No |
| Convert without a bitrate cap | Hardware (constant quality) | Hardware (constant quality) | Original only | Original only |
| HDR Main10 encode | Hardware | Hardware, if the card can encode Main10 | Original only | Original only |
| Dolby Vision profile 5 conversion | No, colours would be ruined | No | No | No |
| Conversion mode: CPU only | Sharing uses CPU, at most 1080p; custom downloads refused | Same | Same | Same |

Windows GPU conversion also refuses non-square pixels, frames over 4096, and rates over 60 fps. Those streams are shared as the original.

AMD and Intel cards stay unused until the bundled FFmpeg and sandbox grow AMF / Quick Sync support.

## Sharing extras that depend on the CPU or the viewer

These run on every supported computer. Speed or availability still depends on hardware.

| Feature | What it needs |
| --- | --- |
| Copy original video to a browser or TV | No conversion hardware. The viewer must decode the source codec. |
| Convert TV audio (DTS, TrueHD, FLAC, and similar) to AC3 | CPU. Needed when the TV cannot play the source audio. |
| Draw picture subtitles (PGS, VobSub, DVB) into a TV stream | CPU overlay. GPU-surface decode turns off while this runs. Real-time speed is a CPU question. |
| Browser H.264 fallback | Host conversion, as in the table above. Asked for when the browser cannot decode HEVC or AV1, or when HDR is shown on an SDR display at 1080p or 720p. |
| Keep the computer awake while sharing or watching | OS power APIs. Playback continues with the screen locked on Windows. |
| Host cache | Disk space (10–100 GB plus 10 GB free). Fill pauses on battery. |
| Home sharing, Tailscale sharing | Network. Tailscale on both ends for away-from-home. |
| Own domain | Windows only: Caddy, the login gateway, and Labs **Public Web Share Gateway**. |
| Auto-host after reboot | Windows hosting scripts. |

## Local AI

Local AI is optional. Without the service, unknown tracks stay, picture subtitles stay as pictures, and LLM cleanup is skipped. The service can run on this computer or on another machine on the home network or Tailscale. Lumex does not choose CUDA, Metal, or CPU; the service does, and `/health` reports the Whisper device.

| Feature | Needs Local AI | Hardware | Without a GPU |
| --- | --- | --- | --- |
| Detect audio language (Whisper) | Yes, Labs **Track Tools** | GPU preferred | CPU, slower. Loads in about 5 s on GPU. |
| Detect subtitle text language | Yes | CPU (`lingua`) | Same |
| Convert PGS picture subtitles to text | Yes, Labs **Track Tools**, OCR ready | GPU helps | CPU. A long track can take a minute or two. |
| Proofread those `.srt` files | Yes, and a text model | GPU memory for the LLM | Smaller model or skip |
| Convert ASS/SSA to `.srt` | No | CPU, inside Lumex | Same |
| File-name cleanup | Yes, and a text model | GPU memory for the LLM | Smaller model or skip |
| Franchise and universe grouping | Yes, and a text model | GPU memory for the LLM | TMDB collections still work; shared universes need the LLM |
| Discover re-ranking (planned) | Yes | Same as the LLM | Not built yet |

Models named in the service docs: `faster-whisper` `large-v3-turbo`, RapidOCR, and Qwen 4B or 9B through `llama.cpp`. Models unload when idle to free GPU memory.

PGS-to-text is not tied to NVIDIA NVENC or Apple VideoToolbox. A PC with no conversion GPU can still OCR subtitles if the Local AI service is running.

## Platform features

| Feature | Apple silicon Mac | Windows x64 |
| --- | --- | --- |
| Menu bar sharing panel | Yes | No |
| System tray | Dock / menu bar | Yes |
| Control another computer's sharing | From the Mac panel, or from any Sharing page | From the Sharing page |
| External local control (Fleet) | No | Yes, Labs |
| Own-domain gateway and auto-host | No | Yes |
| Bundled rclone | Yes | No |
| Folder permission prompt | macOS Downloads and similar | Windows firewall prompt for sharing |
| Remote host playback | Yes | Yes |
| Wake-on-LAN | Needs the sleeping PC's firmware, adapter, and another Lumex on the same LAN to send the packet | Same |
| Microsoft Store package | No | Yes |

## RAM, CPU, disk, battery

These change limits, not whether a feature exists.

| | What changes |
| --- | --- |
| Installed RAM | Playback read-ahead and rewind buffers. Prefetch cache size. Automatic browser-stream count (4 from 16 GB or on Apple silicon, 3 from 8 GB, otherwise 2). |
| CPU cores and RAM | Automatic conversion slots: 3 on Apple silicon, 3 on an NVIDIA PC with 16 GB and 8 threads, 1 or 2 on smaller PCs, 1 when the CPU converts. |
| Worker caps | Conversion workers are limited (50% CPU and 2 GiB). That can make CPU conversion too slow on a weak machine. |
| Disk | Host cache is optional. Converted downloads and cleans need free space for the output. |
| Battery | Background prefetch and host-cache fill pause. |
| Thermal state | Recorded in diagnostics. |

## Devices that watch

The host's hardware is only half of sharing. The viewer decides whether the host must convert.

| Viewer | Original / copied stream | When the host converts |
| --- | --- | --- |
| Lumex on another computer (remote host) | Original when the host sends it | A lower quality is converted on the **host**. The converted stream carries one audio track; text subtitles can be paged separately. PGS stays with the original. |
| Safari, and browsers with HEVC decode | HEVC copied when no quality cap applies | Quality cap, or H.264 if the viewer asks |
| Chrome / Edge without HEVC hardware, Firefox | Often cannot play copied HEVC | Host sends H.264, tone-mapped to SDR if the source is HDR |
| Browser on an SDR display, HDR movie, 1080p or 720p | Other qualities keep HDR and let the browser convert | H.264 SDR at those two qualities |
| iPhone / Android browser | Same codec rules. Home Screen, AirPlay, Picture in Picture on iPhone | Same as the browser |
| DLNA TV | Copied video if the TV can play it and audio is TV-safe | Bitrate or resolution cap, incompatible audio, or picture subtitles burned in |
| Constrained phone or Save-Data | Playback still works | Host may still convert; the page skips heavy preloading |

A browser or TV with its own HEVC and HDR support lets a weak host copy the original stream. A browser without HEVC forces the host to convert, which is where missing conversion hardware shows up.

## What is missing today

| Gap | Who hits it | What happens now |
| --- | --- | --- |
| AMD / Intel GPU conversion on Windows | Most Windows PCs without NVIDIA | Sharing stays on original quality. Custom downloads are unavailable. |
| NVIDIA card without HEVC encode | Older NVIDIA cards | Same as no supported encoder. |
| Custom downloads without conversion hardware | AMD, Intel, CPU-only Windows | Download stops and suggests the original file. |
| Fast H.264 encode on Mac | Apple silicon, when a browser needs H.264 | CPU `libx264`. HEVC sharing still uses VideoToolbox. |
| Hardware AV1 decode in conversion workers | Anyone converting AV1 | CPU `dav1d`. Local playback can still hardware-decode AV1 when the GPU supports it. |
| Intel Mac | Intel Macs | No Lumex build. |
| Windows ARM | ARM PCs | No Lumex build. |
| Local AI on a machine with little GPU memory | Small GPUs, CPU-only AI hosts | Whisper and OCR can fall back to CPU. The 9B LLM may not fit. |
| CET enforcement | Older Windows CPUs | Packaged binaries still run; strict shadow stacks need a recent CPU. |
| Hardware we have not tested | See [platform verification](../development/platform-verification.md#needs-hardware-we-do-not-have) | Checks waiting on a PC without NVIDIA, and on a CET-capable CPU. |

When a new GPU, codec, or Local AI backend is added, add a row or change the matching cell here, and keep the README table short.

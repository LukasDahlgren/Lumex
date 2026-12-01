"""Parse movie filenames and ffprobe metadata for the fallback UI."""

import re


_TAG_CUT_RE = re.compile(
    r"(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|"
    r"WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|"
    r"HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|"
    r"7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)",
    re.IGNORECASE,
)


def parse_title_py(filename: str) -> tuple[str, str]:
    s = re.sub(r"\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$", "", filename or "", flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", re.sub(r"[._]", " ", s)).strip()

    year = ""
    cut_idx = len(s)

    paren_m = re.search(r"\(\s*((?:19|20)\d{2})\s*\)", s)
    if paren_m and paren_m.start() > 0:
        year = paren_m.group(1)
        cut_idx = min(cut_idx, paren_m.start())
    else:
        for m in re.finditer(r"\b((?:19\d{2}|20[0-3]\d))\b", s):
            if m.start() > 0:
                year = m.group(1)
                cut_idx = min(cut_idx, m.start())
                break

    tag_m = _TAG_CUT_RE.search(s)
    if tag_m and tag_m.start() > 0:
        cut_idx = min(cut_idx, tag_m.start())

    title = re.sub(r"[\s\-–—._(\[{~]+$", "", s[:cut_idx]).strip()
    if not title:
        title = s
    return title, year


def normalize_title(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()
    return s


def make_poster_key(title: str, year: str = "") -> str:
    return f"{normalize_title(title)}|{(year or '').strip()}"


def parse_ffprobe_data(probe: dict) -> dict:
    streams = probe.get("streams", [])
    fmt = probe.get("format", {})

    video = None
    for s in streams:
        if s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic", 0) == 0:
            video = s
            break

    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    audio = None
    if audio_streams:
        # Prefer default audio track, otherwise highest channel count
        defaults = [s for s in audio_streams if s.get("disposition", {}).get("default", 0) == 1]
        pool = defaults or audio_streams
        audio = max(pool, key=lambda s: int(s.get("channels", 0) or 0))

    res = None
    hdr = None
    vcodec = None
    if video:
        w = int(video.get("width", 0) or 0)
        h = int(video.get("height", 0) or 0)
        if w >= 3800 or h >= 2000:
            res = "4K"
        elif w >= 1900 or h >= 1000:
            res = "1080p"
        elif w >= 1200 or h >= 700:
            res = "720p"
        elif h > 0:
            res = f"{h}p"

        raw_vc = (video.get("codec_name") or "").lower()
        vc_map = {"hevc": "HEVC", "h264": "H.264", "av1": "AV1", "vp9": "VP9", "mpeg2video": "MPEG-2", "vc1": "VC-1"}
        vcodec = vc_map.get(raw_vc, raw_vc.upper() if raw_vc else None)

        transfer = (video.get("color_transfer") or "").lower()
        side_types = " ".join(str(sd.get("side_data_type", "")) for sd in (video.get("side_data_list") or [])).lower()

        has_dv = ("dovi" in side_types) or ("dolby vision" in side_types)
        has_hdr10plus = ("hdr10+" in side_types) or ("dynamic hdr" in side_types) or ("2094" in side_types)
        has_pq = transfer == "smpte2084"
        has_hlg = transfer == "arib-std-b67"

        if has_dv and has_hdr10plus:
            hdr = "DV + HDR10+"
        elif has_dv and has_pq:
            hdr = "DV + HDR10"
        elif has_dv:
            hdr = "Dolby Vision"
        elif has_hdr10plus:
            hdr = "HDR10+"
        elif has_pq:
            hdr = "HDR10"
        elif has_hlg:
            hdr = "HLG"
        else:
            hdr = "SDR"

    audio_label = None
    if audio:
        ac = (audio.get("codec_name") or "").lower()
        prof = (audio.get("profile") or "").lower()
        ch = int(audio.get("channels", 0) or 0)
        ch_str = {8: "7.1", 6: "5.1", 2: "2.0", 1: "1.0"}.get(ch, f"{ch}ch" if ch else "")

        if ac == "truehd":
            ac_str = "TrueHD Atmos" if "atmos" in prof else "TrueHD"
        elif ac == "dts":
            if "ma" in prof:
                ac_str = "DTS-HD MA"
            elif "hra" in prof:
                ac_str = "DTS-HD"
            elif "x" in prof:
                ac_str = "DTS:X"
            else:
                ac_str = "DTS"
        elif ac == "eac3":
            ac_str = "DD+ Atmos" if "atmos" in prof else "DD+"
        elif ac == "ac3":
            ac_str = "DD"
        elif ac == "flac":
            ac_str = "FLAC"
        elif ac == "aac":
            ac_str = "AAC"
        else:
            ac_str = ac.upper()

        audio_label = f"{ac_str} {ch_str}".strip() if (ac_str or ch_str) else None

    duration_sec = None
    try:
        d = float(fmt.get("duration", 0) or 0)
        if d > 0:
            duration_sec = int(d)
    except Exception:
        pass

    imax = any(
        re.fullmatch(r"title|edition", key, re.IGNORECASE)
        and re.search(r"(?:^|[^a-z0-9])imax(?=$|[^a-z0-9])", value, re.IGNORECASE)
        for tags in (fmt.get("tags", {}), (video or {}).get("tags", {}))
        for key, value in tags.items()
    )

    return {
        "resolution": res,
        "hdr": hdr,
        **({"imax": True} if imax else {}),
        "vcodec": vcodec,
        "audio": audio_label,
        "duration": duration_sec,
    }

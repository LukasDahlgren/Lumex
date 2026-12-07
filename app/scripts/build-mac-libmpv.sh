#!/usr/bin/env bash
set -euo pipefail

# Reproducible build of libmpv for Lumex Player (macOS arm64) against a pinned,
# playback-only FFmpeg that is linked statically into libmpv.2.dylib, so the
# player never loads Homebrew's full, unpinned libavcodec/libavformat.
#
# Pins: mpv below; FFmpeg from build-windows-ffmpeg.sh and dav1d from
# build-mac-ffmpeg.sh, so each version has one place to update.
# License: GPL-3.0-only (FFmpeg --enable-gpl --enable-version3, mpv -Dgpl=true).
#
# Still from Homebrew (none of them demux or decode the movie container): libass
# and its font stack, libplacebo, vulkan-loader/headers, MoltenVK, uchardet,
# little-cms2 and zimg. pkg-config only sees those; Homebrew's FFmpeg is hidden.
# Needs Xcode command line tools (clang, swiftc), python3 and Homebrew.

MPV_VERSION="0.42.0"
MPV_URL="https://github.com/mpv-player/mpv/archive/refs/tags/v${MPV_VERSION}.tar.gz"
MPV_SHA256="bcfebbfa2b65a6d88dc97ea18117831072373e38b5785a2afb874ed4df5070dd"
MACOS_MIN="13.0"
BUILD_TOOLS="meson==1.12.1 ninja==1.13.2 pkgconf==3.0.7.post0"
# Homebrew formulas libmpv may link. Anything else showing up in libmpv's load
# commands fails the build.
HOMEBREW_DEPS="libass libplacebo vulkan-loader vulkan-headers molten-vk uchardet little-cms2 zimg"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${LUMEX_LIBMPV_OUT_DIR:-${APP_ROOT}/resources-libmpv-mac}"
WORK_DIR="${LUMEX_FFMPEG_WORK_DIR:-${APP_ROOT}/.tmp-ffmpeg-build}/mac-libmpv"
# Shares downloads with build-mac-ffmpeg.sh.
CACHE_DIR="${LUMEX_FFMPEG_CACHE_DIR:-${APP_ROOT}/.tmp-ffmpeg-build/mac/cache}"
PREFIX="${WORK_DIR}/prefix"

if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  echo "ERROR: build-mac-libmpv.sh builds Apple Silicon binaries on an Apple Silicon Mac." >&2
  exit 1
fi
for tool in xcrun python3 curl brew; do
  command -v "${tool}" >/dev/null || { echo "ERROR: ${tool} is required." >&2; exit 1; }
done
BREW_PREFIX="$(brew --prefix)"
for formula in ${HOMEBREW_DEPS}; do
  [ -d "${BREW_PREFIX}/opt/${formula}" ] || { echo "ERROR: brew install ${HOMEBREW_DEPS}" >&2; exit 1; }
done

read_pin() { sed -n "s/^$2=\"\(.*\)\"$/\1/p" "${SCRIPT_DIR}/$1"; }
FFMPEG_VERSION="$(read_pin build-windows-ffmpeg.sh FFMPEG_VERSION)"
FFMPEG_SHA256="$(read_pin build-windows-ffmpeg.sh FFMPEG_SHA256)"
DAV1D_VERSION="$(read_pin build-mac-ffmpeg.sh DAV1D_VERSION)"
DAV1D_SHA256="$(read_pin build-mac-ffmpeg.sh DAV1D_SHA256)"
FFMPEG_URL="https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz"
DAV1D_URL="https://code.videolan.org/videolan/dav1d/-/archive/${DAV1D_VERSION}/dav1d-${DAV1D_VERSION}.tar.bz2"
if [ -z "${FFMPEG_VERSION}" ] || [ "${#FFMPEG_SHA256}" -ne 64 ] || [ -z "${DAV1D_VERSION}" ] || [ "${#DAV1D_SHA256}" -ne 64 ]; then
  echo "ERROR: could not read the FFmpeg and dav1d pins from the FFmpeg build scripts" >&2
  exit 1
fi

export MACOSX_DEPLOYMENT_TARGET="${MACOS_MIN}"
export CC=/usr/bin/clang CXX=/usr/bin/clang++ SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
HARDEN="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 -mmacosx-version-min=${MACOS_MIN}"
JOBS="$(sysctl -n hw.logicalcpu)"

mkdir -p "${CACHE_DIR}"

fetch() { # url sha256 file
  local archive="${CACHE_DIR}/$3"
  if [ ! -f "${archive}" ]; then
    echo "Downloading $1..." >&2
    curl -fsSL --retry 3 --retry-delay 2 -o "${archive}.tmp" "$1"
    mv "${archive}.tmp" "${archive}"
  fi
  local actual
  actual="$(shasum -a 256 "${archive}" | awk '{print tolower($1)}')"
  if [ "${actual}" != "$2" ]; then
    echo "SHA-256 mismatch for ${archive}: got ${actual}, expected $2" >&2
    exit 1
  fi
  echo "${archive}"
}

FFMPEG_ARCHIVE="$(fetch "${FFMPEG_URL}" "${FFMPEG_SHA256}" "ffmpeg-${FFMPEG_VERSION}.tar.xz")"
DAV1D_ARCHIVE="$(fetch "${DAV1D_URL}" "${DAV1D_SHA256}" "dav1d-${DAV1D_VERSION}.tar.bz2")"
MPV_ARCHIVE="$(fetch "${MPV_URL}" "${MPV_SHA256}" "mpv-${MPV_VERSION}.tar.gz")"

SRC="${WORK_DIR}/src"
rm -rf "${SRC}" "${PREFIX}"
mkdir -p "${SRC}" "${PREFIX}/lib/pkgconfig"
for archive in "${FFMPEG_ARCHIVE}" "${DAV1D_ARCHIVE}" "${MPV_ARCHIVE}"; do
  tar -xf "${archive}" -C "${SRC}"
done

VENV="${WORK_DIR}/venv"
if [ ! -x "${VENV}/bin/meson" ] || [ "$(cat "${VENV}/.tools" 2>/dev/null)" != "${BUILD_TOOLS}" ]; then
  rm -rf "${VENV}"
  python3 -m venv "${VENV}"
  # shellcheck disable=SC2086
  "${VENV}/bin/pip" install --quiet --disable-pip-version-check ${BUILD_TOOLS}
  echo "${BUILD_TOOLS}" > "${VENV}/.tools"
fi
export PATH="${VENV}/bin:${PATH}"
PKG_CONFIG="$(command -v pkgconf)"

# pkg-config sees our prefix first, then Homebrew's .pc files minus every FFmpeg
# library (and the dav1d/codec libraries we build or do not want).
BREW_PC="${WORK_DIR}/brew-pkgconfig"
rm -rf "${BREW_PC}"
mkdir -p "${BREW_PC}"
# Homebrew's own pkg-config also searches its macOS system dir (zlib, bzip2, ...).
BREW_SYSTEM_PC="${BREW_PREFIX}/Library/Homebrew/os/mac/pkgconfig/$(sw_vers -productVersion | cut -d. -f1)"
for dir in "${BREW_PREFIX}/lib/pkgconfig" "${BREW_PREFIX}/share/pkgconfig" "${BREW_SYSTEM_PC}"; do
  [ -d "${dir}" ] || continue
  for pc in "${dir}"/*.pc; do
    case "$(basename "${pc}")" in
      libav*.pc|libsw*.pc|libpostproc.pc|dav1d.pc|libarchive.pc|libbluray.pc|mujs.pc|luajit.pc|lua*.pc|rubberband.pc|libcurl.pc) continue ;;
    esac
    ln -sf "${pc}" "${BREW_PC}/"
  done
done
export PKG_CONFIG_LIBDIR="${PREFIX}/lib/pkgconfig:${BREW_PC}"
unset PKG_CONFIG_PATH

echo "Building dav1d ${DAV1D_VERSION}..."
(
  cd "${SRC}/dav1d-${DAV1D_VERSION}"
  CFLAGS="${HARDEN}" LDFLAGS="-mmacosx-version-min=${MACOS_MIN}" meson setup build --prefix="${PREFIX}" --libdir=lib \
    --buildtype=release --default-library=static -Denable_tools=false -Denable_tests=false >/dev/null
  ninja -C build >/dev/null
  ninja -C build install >/dev/null
)

# Playback allowlist. Containers follow the library's extensions (mkv, mp4, avi,
# mov, m4v, webm, ts, m2ts, wmv, mpg, mpeg, flv) plus sidecar subtitles; http/tcp
# carry the loopback stream (http://127.0.0.1) and nothing else: no TLS library.
# The only encoder is png, for mpv screenshots (the native smoke test uses them).
FFMPEG_BUILD="${WORK_DIR}/build-ffmpeg"
rm -rf "${FFMPEG_BUILD}"
mkdir -p "${FFMPEG_BUILD}"
echo "Configuring playback FFmpeg ${FFMPEG_VERSION} for libmpv..."
(
  cd "${FFMPEG_BUILD}"
  if ! "${SRC}/ffmpeg-${FFMPEG_VERSION}/configure" \
    --prefix="${PREFIX}" \
    --arch=arm64 \
    --cc="${CC}" \
    --pkg-config="${PKG_CONFIG}" \
    --pkg-config-flags=--static \
    --extra-cflags="${HARDEN} -I${PREFIX}/include" \
    --extra-ldflags="-mmacosx-version-min=${MACOS_MIN} -L${PREFIX}/lib" \
    --enable-gpl \
    --enable-version3 \
    --enable-static \
    --disable-shared \
    --enable-pic \
    --disable-programs \
    --disable-doc \
    --disable-debug \
    --disable-autodetect \
    --disable-avdevice \
    --disable-devices \
    --disable-everything \
    --enable-zlib \
    --enable-iconv \
    --enable-libdav1d \
    --enable-videotoolbox \
    --enable-protocol=file,pipe,fd,http,tcp \
    --enable-demuxer=matroska,mov,avi,asf,mpegts,mpegps,mpegvideo,flv,srt,ass,webvtt \
    --enable-decoder=h264,hevc,av1,libdav1d,vp9,vp8,mpeg1video,mpeg2video,mpeg4,msmpeg4v2,msmpeg4v3,h263,flv,wmv1,wmv2,wmv3,vc1,prores,mjpeg,png,aac,aac_latm,ac3,eac3,dca,truehd,mlp,flac,opus,vorbis,mp1,mp2,mp3,mp1float,mp2float,mp3float,alac,wmav1,wmav2,wmapro,wmalossless,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_f64le,pcm_u8,pcm_bluray,pcm_dvd,subrip,srt,ass,ssa,webvtt,movtext,pgssub,dvdsub,dvbsub \
    --enable-encoder=png \
    --enable-hwaccel=h264_videotoolbox,hevc_videotoolbox,av1_videotoolbox,vp9_videotoolbox,mpeg1_videotoolbox,mpeg2_videotoolbox,mpeg4_videotoolbox,h263_videotoolbox,prores_videotoolbox \
    --enable-parser=h264,hevc,av1,vp9,vp8,mpegvideo,mpeg4video,h263,vc1,mjpeg,png,aac,aac_latm,ac3,dca,mlp,flac,opus,vorbis,mpegaudio,dvdsub,dvbsub \
    --enable-bsf=extract_extradata,h264_mp4toannexb,hevc_mp4toannexb,vp9_superframe_split,null \
    --enable-filter=buffer,buffersink,abuffer,abuffersink,format,aformat,null,anull,scale,aresample,bwdif,yadif,rotate,transpose,hflip,vflip; then
    echo "FFmpeg configure failed; tail of ffbuild/config.log:" >&2
    tail -n 60 ffbuild/config.log >&2 || true
    exit 1
  fi
  echo "Building FFmpeg ${FFMPEG_VERSION} with ${JOBS} jobs..."
  make -j"${JOBS}" >/dev/null
  make install >/dev/null
)

# libmpv links FFmpeg statically, so meson (which does not pass --static) needs
# the private dependencies (frameworks, dav1d, zlib, iconv) in the public fields.
for pc in "${PREFIX}"/lib/pkgconfig/lib{avcodec,avformat,avfilter,avutil,swscale,swresample}.pc; do
  awk '
    /^Libs\.private:/ { sub(/^Libs\.private:/, ""); priv_libs = priv_libs $0; next }
    /^Requires\.private:/ { sub(/^Requires\.private:/, ""); priv_req = priv_req $0; next }
    { lines[++n] = $0 }
    END {
      for (i = 1; i <= n; i++) {
        line = lines[i]
        if (line ~ /^Libs:/) line = line priv_libs
        if (line ~ /^Requires:/) line = line (priv_req != "" ? ", " priv_req : "")
        print line
      }
    }' "${pc}" > "${pc}.tmp"
  mv "${pc}.tmp" "${pc}"
done

echo "Building libmpv ${MPV_VERSION}..."
MPV_PREFIX_DIR="${WORK_DIR}/mpv-prefix"
rm -rf "${MPV_PREFIX_DIR}"
(
  cd "${SRC}/mpv-${MPV_VERSION}"
  CFLAGS="${HARDEN}" LDFLAGS="-mmacosx-version-min=${MACOS_MIN} -Wl,-headerpad_max_install_names" \
  # sysconfdir is baked in as mpv's system config dir; point it at an empty,
  # root-owned path instead of the build directory (config=no skips it anyway).
  meson setup build --prefix="${MPV_PREFIX_DIR}" --libdir=lib --sysconfdir=/var/empty --buildtype=release --default-library=shared \
    -Dlibmpv=true -Dcplayer=false -Dgpl=true -Dbuild-date=false -Dtests=false -Dfuzzers=false \
    -Dmanpage-build=disabled -Dhtml-build=disabled -Dpdf-build=disabled \
    -Dlua=disabled -Djavascript=disabled -Dlibarchive=disabled -Dlibbluray=disabled \
    -Ddvdnav=disabled -Dcdda=disabled -Ddvbin=disabled -Ddvda=disabled -Dvapoursynth=disabled \
    -Drubberband=disabled -Dlibcurl=disabled -Djpeg=disabled -Dlibavdevice=disabled \
    -Dsubrandr=disabled -Dcplugins=disabled -Dshaderc=disabled -Dspirv-cross=disabled \
    -Dzlib=enabled -Diconv=enabled -Duchardet=enabled -Dlcms2=enabled -Dzimg=enabled \
    -Dvulkan=enabled -Dvideotoolbox-pl=enabled -Dcoreaudio=enabled -Dcocoa=enabled \
    -Dswift-build=enabled -Dmacos-cocoa-cb=enabled -Dmacos-media-player=enabled
  ninja -C build >/dev/null
  ninja -C build install >/dev/null
)

LIBMPV="${MPV_PREFIX_DIR}/lib/libmpv.2.dylib"
[ -f "${LIBMPV}" ] || { echo "ERROR: ${LIBMPV} was not built" >&2; exit 1; }

# Verify: arm64, FFmpeg linked in rather than loaded, and every non-system
# dependency from an allowed Homebrew formula (resolved through opt/ links).
lipo "${LIBMPV}" -verify_arch arm64
minos="$(otool -l "${LIBMPV}" | awk '/LC_BUILD_VERSION/ {found=1} found && $1 == "minos" {print $2; exit}')"
[ "${minos}" = "${MACOS_MIN}" ] || { echo "ERROR: libmpv requires macOS ${minos}, expected ${MACOS_MIN}" >&2; exit 1; }
libs="$(otool -L "${LIBMPV}" | tail -n +2 | awk '{print $1}')"
echo "Libraries for libmpv:"
printf '  %s\n' ${libs}
allowed_brew="$(printf '%s|' ${HOMEBREW_DEPS})"
allowed="^(/usr/lib/|/System/Library/|${BREW_PREFIX}/opt/(${allowed_brew%|})/lib/|${MPV_PREFIX_DIR}/lib/libmpv)"
if printf '%s\n' ${libs} | grep -Ev "${allowed}" | grep -q .; then
  echo "ERROR: libmpv links a library outside the allowlist:" >&2
  printf '%s\n' ${libs} | grep -Ev "${allowed}" >&2
  exit 1
fi
if printf '%s\n' ${libs} | grep -Eq '/lib(av(codec|format|filter|util|device)|sw(scale|resample)|postproc|dav1d|curl)[.0-9]*\.dylib$'; then
  echo "ERROR: libmpv loads FFmpeg, dav1d or libcurl dynamically" >&2
  exit 1
fi
nm -gU "${LIBMPV}" | grep -q ' _mpv_create$' || { echo "ERROR: libmpv does not export mpv_create" >&2; exit 1; }
if strings "${LIBMPV}" | grep -q "${MPV_PREFIX_DIR}/etc"; then
  echo "ERROR: libmpv embeds the build directory as its config dir" >&2
  exit 1
fi

# Check the linked-in FFmpeg's protocol and hwaccel sets through the dylib itself.
CHECK="${WORK_DIR}/check-libmpv-ffmpeg"
cat > "${CHECK}.c" <<'EOF'
#include <stdio.h>
#include <string.h>
#include <dlfcn.h>
typedef const char *(*avio_enum_fn)(void **, int);
typedef int (*hw_iter_fn)(int);
typedef const char *(*hw_name_fn)(int);
int main(int argc, char **argv) {
    void *lib = dlopen(argv[1], RTLD_NOW | RTLD_LOCAL);
    if (!lib) { fprintf(stderr, "%s\n", dlerror()); return 1; }
    avio_enum_fn avio_enum = (avio_enum_fn)dlsym(lib, "avio_enum_protocols");
    hw_iter_fn hw_iter = (hw_iter_fn)dlsym(lib, "av_hwdevice_iterate_types");
    hw_name_fn hw_name = (hw_name_fn)dlsym(lib, "av_hwdevice_get_type_name");
    if (!avio_enum || !hw_iter || !hw_name) { fprintf(stderr, "FFmpeg symbols are not exported\n"); return 2; }
    for (int output = 0; output <= 1; output++) {
        void *opaque = NULL; const char *name;
        while ((name = avio_enum(&opaque, output))) printf("protocol %s\n", name);
    }
    for (int type = hw_iter(0); type; type = hw_iter(type)) printf("hwdevice %s\n", hw_name(type));
    return argc > 2;
}
EOF
"${CC}" -O1 "${CHECK}.c" -o "${CHECK}"
if report="$("${CHECK}" "${LIBMPV}")"; then
  protocols="$(sed -n 's/^protocol //p' <<< "${report}" | sort -u | tr '\n' ' ')"
  if [ "${protocols}" != "fd file http pipe tcp " ]; then
    echo "ERROR: unexpected protocols in libmpv's FFmpeg: ${protocols}" >&2
    exit 1
  fi
  grep -qx 'hwdevice videotoolbox' <<< "${report}" || { echo "ERROR: VideoToolbox hwdevice is missing" >&2; exit 1; }
  echo "FFmpeg protocols: ${protocols}"
else
  # mpv may hide FFmpeg's symbols; the allowlist above already proved there is no
  # dynamic FFmpeg, so fall back to checking the static libraries we linked.
  protocols="$(nm "${PREFIX}/lib/libavformat.a" 2>/dev/null | sed -n 's/.* [DS] _ff_\(.*\)_protocol$/\1/p' | sort -u | tr '\n' ' ')"
  if [ "${protocols}" != "fd file http pipe tcp " ]; then
    echo "ERROR: unexpected protocols in libavformat.a: ${protocols}" >&2
    exit 1
  fi
  echo "FFmpeg protocols (static library): ${protocols}"
fi

rm -rf "${OUT_DIR}"
mkdir -p "${OUT_DIR}/lib" "${OUT_DIR}/include"
cp "${LIBMPV}" "${OUT_DIR}/lib/libmpv.2.dylib"
ln -s libmpv.2.dylib "${OUT_DIR}/lib/libmpv.dylib"
cp -R "${MPV_PREFIX_DIR}/include/mpv" "${OUT_DIR}/include/mpv"
# An absolute id lets tests link and run against it; build-mac-player.mjs rewrites it when bundling.
install_name_tool -id "${OUT_DIR}/lib/libmpv.2.dylib" "${OUT_DIR}/lib/libmpv.2.dylib"
codesign --force --sign - "${OUT_DIR}/lib/libmpv.2.dylib"

{
  echo "mpv: ${MPV_VERSION} (libmpv only)"
  echo "Source: ${MPV_URL}"
  echo "SHA-256: ${MPV_SHA256}"
  echo "FFmpeg: ${FFMPEG_VERSION} (static, playback allowlist)"
  echo "FFmpeg source: ${FFMPEG_URL}"
  echo "FFmpeg SHA-256: ${FFMPEG_SHA256}"
  echo "libdav1d: ${DAV1D_VERSION} (${DAV1D_URL}, SHA-256 ${DAV1D_SHA256})"
  echo "License: GPL-3.0-only"
  echo "Toolchain: $(${CC} --version | head -n 1), macOS SDK $(xcrun --show-sdk-version), minimum macOS ${MACOS_MIN}"
  echo "Hardening: stack protector, FORTIFY_SOURCE"
  echo "Disabled in mpv: lua, javascript, libarchive, libbluray, dvdnav, cdda, libcurl, rubberband, vapoursynth, jpeg, libavdevice"
  for formula in ${HOMEBREW_DEPS}; do
    echo "Homebrew ${formula}: $(brew list --versions "${formula}" | awk '{print $2}')"
  done
} > "${OUT_DIR}/MPV-PROVENANCE.txt"

echo "Built libmpv ${MPV_VERSION} with FFmpeg ${FFMPEG_VERSION} into ${OUT_DIR}"
ls -lh "${OUT_DIR}/lib/libmpv.2.dylib"

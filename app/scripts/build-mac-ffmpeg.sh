#!/usr/bin/env bash
set -euo pipefail

# Reproducible build of minimal static macOS arm64 ffmpeg and ffprobe for Lumex.
# Mirrors build-windows-ffmpeg.sh: the same FFmpeg pin (read from that script, so
# there is one version to update) and the same allowlist of protocols, formats,
# codecs and filters except for VideoToolbox decode, scaling and encode in place of NVENC. libx264,
# libx265 (8/10/12-bit) and libdav1d are built from pinned sources as static
# libraries, so the binaries depend on nothing outside macOS.
# License: GPL-3.0-only (matching app/package.json; enables libx264 and libx265).
#
# Needs Xcode command line tools, cmake and python3. meson, ninja and pkg-config
# are installed into a venv under the work directory; Homebrew is never used.

X264_COMMIT="b35605ace3ddf7c1a5d67a2eb553f034aef41d55" # r3222
X264_URL="https://code.videolan.org/videolan/x264/-/archive/${X264_COMMIT}/x264-${X264_COMMIT}.tar.bz2"
# GitLab builds /-/archive/ tarballs on demand and has changed their bytes before. A
# mismatch here fails closed; check the commit is unchanged and re-pin the hash.
X264_SHA256="6eeb82934e69fd51e043bd8c5b0d152839638d1ce7aa4eea65a3fedcf83ff224"
X265_VERSION="4.3"
X265_URL="https://github.com/Multicorewareinc/x265/releases/download/${X265_VERSION}/x265_${X265_VERSION}.tar.gz"
X265_SHA256="83c53e4c8bbb8f1e33ed59e10a7d621d1d7801ca853910c3eb41f038b8ffb121"
DAV1D_VERSION="1.5.5"
DAV1D_URL="https://code.videolan.org/videolan/dav1d/-/archive/${DAV1D_VERSION}/dav1d-${DAV1D_VERSION}.tar.bz2"
DAV1D_SHA256="afc5378daba30eafd11d7b4f0ec863270d7b175f38393a2e1e0ff76f3a45c8b9"
# Electron's own minimum (LSMinimumSystemVersion of Electron.app); the binaries
# must not require a newer macOS than the app they ship in.
MACOS_MIN="13.0"
BUILD_TOOLS="meson==1.12.1 ninja==1.13.2 pkgconf==3.0.7.post0"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${LUMEX_FFMPEG_OUT_DIR:-${APP_ROOT}/resources-bin}"
WORK_DIR="${LUMEX_FFMPEG_WORK_DIR:-${APP_ROOT}/.tmp-ffmpeg-build}/mac"
CACHE_DIR="${LUMEX_FFMPEG_CACHE_DIR:-${WORK_DIR}/cache}"
PREFIX="${WORK_DIR}/prefix"

if [ "$(uname -s)" != "Darwin" ] || [ "$(uname -m)" != "arm64" ]; then
  echo "ERROR: build-mac-ffmpeg.sh builds Apple Silicon binaries on an Apple Silicon Mac." >&2
  exit 1
fi
for tool in xcrun cmake python3 curl; do
  command -v "${tool}" >/dev/null || { echo "ERROR: ${tool} is required." >&2; exit 1; }
done

# The FFmpeg pin lives in build-windows-ffmpeg.sh (media-provenance.mjs and the
# weekly update check read it there).
read_pin() { sed -n "s/^$1=\"\(.*\)\"$/\1/p" "${SCRIPT_DIR}/build-windows-ffmpeg.sh"; }
FFMPEG_VERSION="$(read_pin FFMPEG_VERSION)"
FFMPEG_SHA256="$(read_pin FFMPEG_SHA256)"
FFMPEG_TARBALL="ffmpeg-${FFMPEG_VERSION}.tar.xz"
FFMPEG_URL="https://ffmpeg.org/releases/${FFMPEG_TARBALL}"
if [ -z "${FFMPEG_VERSION}" ] || [ "${#FFMPEG_SHA256}" -ne 64 ]; then
  echo "ERROR: could not read the FFmpeg pin from build-windows-ffmpeg.sh" >&2
  exit 1
fi

export MACOSX_DEPLOYMENT_TARGET="${MACOS_MIN}"
export CC=/usr/bin/clang CXX=/usr/bin/clang++ SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
HARDEN="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 -mmacosx-version-min=${MACOS_MIN}"
JOBS="$(sysctl -n hw.logicalcpu)"

mkdir -p "${OUT_DIR}" "${CACHE_DIR}"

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

X264_ARCHIVE="$(fetch "${X264_URL}" "${X264_SHA256}" "x264-${X264_COMMIT}.tar.bz2")"
X265_ARCHIVE="$(fetch "${X265_URL}" "${X265_SHA256}" "x265_${X265_VERSION}.tar.gz")"
DAV1D_ARCHIVE="$(fetch "${DAV1D_URL}" "${DAV1D_SHA256}" "dav1d-${DAV1D_VERSION}.tar.bz2")"
FFMPEG_ARCHIVE="$(fetch "${FFMPEG_URL}" "${FFMPEG_SHA256}" "${FFMPEG_TARBALL}")"

# Fresh sources and prefix every run; only downloads and the tool venv are reused.
SRC="${WORK_DIR}/src"
rm -rf "${SRC}" "${PREFIX}"
mkdir -p "${SRC}" "${PREFIX}"
for archive in "${X264_ARCHIVE}" "${X265_ARCHIVE}" "${DAV1D_ARCHIVE}" "${FFMPEG_ARCHIVE}"; do
  tar -xf "${archive}" -C "${SRC}"
done

VENV="${WORK_DIR}/venv"
if ! "${VENV}/bin/meson" --version >/dev/null 2>&1 || [ "$(cat "${VENV}/.tools" 2>/dev/null)" != "${BUILD_TOOLS}" ]; then
  rm -rf "${VENV}"
  python3 -m venv "${VENV}"
  # shellcheck disable=SC2086
  "${VENV}/bin/pip" install --quiet --disable-pip-version-check ${BUILD_TOOLS}
  echo "${BUILD_TOOLS}" > "${VENV}/.tools"
fi
export PATH="${VENV}/bin:${PATH}"
# Only the pinned libraries in our prefix: never Homebrew's x264/x265/dav1d.
export PKG_CONFIG_LIBDIR="${PREFIX}/lib/pkgconfig"
unset PKG_CONFIG_PATH
PKG_CONFIG="$(command -v pkgconf)"

echo "Building x264 ${X264_COMMIT}..."
(
  cd "${SRC}/x264-${X264_COMMIT}"
  ./configure --prefix="${PREFIX}" --enable-static --disable-cli --enable-pic --disable-opencl \
    --disable-lavf --disable-swscale --disable-ffms --disable-gpac --disable-lsmash \
    --extra-cflags="${HARDEN}" --extra-ldflags="-mmacosx-version-min=${MACOS_MIN}" >/dev/null
  make -j"${JOBS}" >/dev/null
  make install-lib-static >/dev/null
)

echo "Building x265 ${X265_VERSION} (8-bit with linked 10- and 12-bit)..."
X265_SRC="${SRC}/x265_${X265_VERSION}/source"
x265_cmake() { # build-dir extra-args...
  local dir="$1"; shift
  rm -rf "${dir}" # CMake caches absolute paths; never reuse a stale build dir.
  cmake -S "${X265_SRC}" -B "${dir}" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
    -DCMAKE_OSX_DEPLOYMENT_TARGET="${MACOS_MIN}" -DCMAKE_OSX_ARCHITECTURES=arm64 \
    -DCMAKE_C_FLAGS="${HARDEN}" -DCMAKE_CXX_FLAGS="${HARDEN}" \
    -DENABLE_SHARED=OFF -DENABLE_CLI=OFF "$@" >/dev/null
  cmake --build "${dir}" -j "${JOBS}" >/dev/null
}
x265_cmake "${WORK_DIR}/x265-12" -DHIGH_BIT_DEPTH=ON -DMAIN12=ON -DEXPORT_C_API=OFF
x265_cmake "${WORK_DIR}/x265-10" -DHIGH_BIT_DEPTH=ON -DEXPORT_C_API=OFF
# The 8-bit library calls into the 10- and 12-bit ones; merge all three into one archive.
# x265 only honours LINKED_10BIT/LINKED_12BIT when EXTRA_LIB is set; without it the
# library is silently 8-bit only and FFmpeg downconverts 10-bit sources.
cp "${WORK_DIR}/x265-10/libx265.a" "${WORK_DIR}/x265-10/libx265_main10.a"
cp "${WORK_DIR}/x265-12/libx265.a" "${WORK_DIR}/x265-12/libx265_main12.a"
x265_cmake "${WORK_DIR}/x265-8" -DCMAKE_INSTALL_PREFIX="${PREFIX}" \
  -DEXTRA_LIB="x265_main10.a;x265_main12.a" -DEXTRA_LINK_FLAGS="-L${WORK_DIR}/x265-10 -L${WORK_DIR}/x265-12" \
  -DLINKED_10BIT=ON -DLINKED_12BIT=ON
cmake --install "${WORK_DIR}/x265-8" >/dev/null
libtool -static -no_warning_for_no_symbols -o "${PREFIX}/lib/libx265.a" "${WORK_DIR}/x265-8/libx265.a" \
  "${WORK_DIR}/x265-10/libx265.a" "${WORK_DIR}/x265-12/libx265.a"
# x265.pc lists libc++ as -lc++ in Libs.private; FFmpeg links it statically via pkg-config --static.

echo "Building dav1d ${DAV1D_VERSION}..."
(
  cd "${SRC}/dav1d-${DAV1D_VERSION}"
  CFLAGS="${HARDEN}" LDFLAGS="-mmacosx-version-min=${MACOS_MIN}" meson setup build --prefix="${PREFIX}" --libdir=lib \
    --buildtype=release --default-library=static -Denable_tools=false -Denable_tests=false >/dev/null
  ninja -C build >/dev/null
  ninja -C build install >/dev/null
)

# FFmpeg stretches a subtitle that is showing when a fragment closes up to the next queued one, so it
# would stay on screen through the pause between them. Subtitles already carry their real length.
MOVENC="${SRC}/ffmpeg-${FFMPEG_VERSION}/libavformat/movenc.c"
sed -i '' 's/if (!track->end_reliable) {/if (!track->end_reliable \&\& track->par->codec_type != AVMEDIA_TYPE_SUBTITLE) {/' "${MOVENC}"
[ "$(grep -c 'end_reliable && track->par->codec_type != AVMEDIA_TYPE_SUBTITLE' "${MOVENC}")" = 1 ] ||
  { echo "ERROR: could not apply the subtitle length fix to movenc.c" >&2; exit 1; }

FFMPEG_BUILD="${WORK_DIR}/build-ffmpeg"
rm -rf "${FFMPEG_BUILD}"
mkdir -p "${FFMPEG_BUILD}"
cd "${FFMPEG_BUILD}"

echo "Configuring minimal FFmpeg ${FFMPEG_VERSION} (arm64, macOS ${MACOS_MIN}+)..."
if ! "${SRC}/ffmpeg-${FFMPEG_VERSION}/configure" \
  --arch=arm64 \
  --cc="${CC}" \
  --cxx="${CXX}" \
  --pkg-config="${PKG_CONFIG}" \
  --pkg-config-flags=--static \
  --extra-cflags="${HARDEN} -I${PREFIX}/include" \
  --extra-ldflags="-mmacosx-version-min=${MACOS_MIN} -L${PREFIX}/lib" \
  --extra-libs="-lc++" \
  --enable-gpl \
  --enable-version3 \
  --enable-static \
  --disable-shared \
  --enable-ffmpeg \
  --enable-ffprobe \
  --disable-ffplay \
  --disable-doc \
  --disable-debug \
  --disable-autodetect \
  --disable-network \
  --disable-avdevice \
  --disable-devices \
  --disable-indevs \
  --disable-outdevs \
  --disable-hwaccels \
  --disable-everything \
  --enable-zlib \
  --enable-libdav1d \
  --enable-libx264 \
  --enable-libx265 \
  --enable-videotoolbox \
  --enable-hwaccel=h264_videotoolbox,hevc_videotoolbox \
  --enable-protocol=file,pipe,fd \
  --enable-demuxer=matroska,mov,avi,asf,mpegts,rawvideo \
  --enable-muxer=matroska,mp4,mpegts,rawvideo,null,srt,pcm_s16le \
  --enable-decoder=h264,hevc,libdav1d,vp9,vp8,mpeg2video,mpeg4,vc1,rawvideo,aac,ac3,eac3,dca,truehd,mlp,flac,opus,vorbis,mp3,mp2,alac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_u8,subrip,srt,ass,ssa,webvtt,movtext,pgssub,dvdsub,dvbsub \
  --enable-encoder=hevc_videotoolbox,libx264,libx265,rawvideo,aac,ac3,flac,pcm_s16le,subrip,srt \
  --enable-parser=h264,hevc,av1,vp9,vp8,mpegvideo,mpeg4video,vc1,aac,aac_latm,ac3,dca,mlp,flac,opus,vorbis,mpegaudio \
  --enable-bsf=aac_adtstoasc,av1_metadata,extract_extradata,filter_units,h264_metadata,h264_mp4toannexb,hevc_metadata,hevc_mp4toannexb,vp9_superframe,vp9_superframe_split,null \
  --enable-filter=pad,fps,setparams,scale,overlay,scale_vt,format,lutrgb,colorchannelmixer,aformat,aresample,null,anull,buffersink,abuffersink,buffer,abuffer,fifo,afifo,copy,acopy; then
  echo "FFmpeg configure failed; tail of ffbuild/config.log:" >&2
  tail -n 60 ffbuild/config.log >&2 || true
  exit 1
fi

echo "Building FFmpeg ${FFMPEG_VERSION} with ${JOBS} jobs..."
make -j"${JOBS}" ffmpeg ffprobe >/dev/null

# Stripping invalidates the linker's ad-hoc signature, so sign afterwards
# (arm64 macOS kills unsigned binaries). electron-builder re-signs the bundle.
strip -x ffmpeg ffprobe
codesign --force --sign - ffmpeg ffprobe

# Verify: arm64, the right minimum macOS, only system libraries and frameworks,
# no socket API, and only the file/pipe/fd protocols.
ALLOWED_LIBS='^(/usr/lib/libSystem\.B\.dylib|/usr/lib/libc\+\+\.1\.dylib|/usr/lib/libz\.1\.dylib|/usr/lib/libiconv\.2\.dylib|/usr/lib/libbz2\.1\.0\.dylib|/System/Library/Frameworks/(VideoToolbox|CoreMedia|CoreVideo|CoreFoundation|CoreServices|IOSurface)\.framework/.+)$'
FORBIDDEN_SYMBOLS='^_(socket|connect|getaddrinfo|bind|listen|accept|gethostbyname|sendto|recvfrom)$'
for bin in ffmpeg ffprobe; do
  lipo "${bin}" -verify_arch arm64
  minos="$(otool -l "${bin}" | awk '/LC_BUILD_VERSION/ {found=1} found && $1 == "minos" {print $2; exit}')"
  if [ "${minos}" != "${MACOS_MIN}" ]; then
    echo "ERROR: ${bin} requires macOS ${minos}, expected ${MACOS_MIN}" >&2
    exit 1
  fi
  libs="$(otool -L "${bin}" | tail -n +2 | awk '{print $1}')"
  echo "Libraries for ${bin}:"
  printf '  %s\n' ${libs}
  if printf '%s\n' ${libs} | grep -Ev "${ALLOWED_LIBS}" | grep -q .; then
    echo "ERROR: ${bin} links a library outside the allowlist!" >&2
    exit 1
  fi
  if nm -u "${bin}" | grep -E "${FORBIDDEN_SYMBOLS}" >/dev/null; then
    echo "ERROR: ${bin} imports a socket API!" >&2
    nm -u "${bin}" | grep -E "${FORBIDDEN_SYMBOLS}" >&2
    exit 1
  fi
  codesign --verify --strict "${bin}"
done
protocols="$(./ffmpeg -hide_banner -protocols | awk '/^Input:|^Output:/ {next} NR > 1 {print $1}' | sort -u | tr '\n' ' ')"
if [ "${protocols}" != "fd file pipe " ]; then
  echo "ERROR: unexpected protocols: ${protocols}" >&2
  exit 1
fi
./ffmpeg -hide_banner -encoders | grep hevc_videotoolbox >/dev/null || { echo "ERROR: hevc_videotoolbox is missing" >&2; exit 1; }
# Web Sharing's lossless audio path (?sound=flac, src/main/flac-support.ts).
./ffmpeg -hide_banner -encoders | grep -E '^ *A\S* +flac ' >/dev/null || { echo "ERROR: flac encoder is missing" >&2; exit 1; }
# Raw PCM clips for spoken-language detection (src/main/track-detect.ts).
./ffmpeg -hide_banner -h muxer=s16le 2>&1 | grep '^Muxer s16le' >/dev/null &&
  ./ffmpeg -hide_banner -encoders 2>&1 | grep -E '^ *A\S* +pcm_s16le ' >/dev/null ||
  { echo "ERROR: raw PCM output (pcm_s16le, s16le) is missing" >&2; exit 1; }
# Removes NAL units from copied video; the app does not use it yet. filter_units handles H.264 and
# HEVC only when h264_metadata and hevc_metadata are enabled too, so check the codecs, not just the name.
for codec in h264 hevc; do
  ./ffmpeg -hide_banner -h bsf=filter_units 2>&1 | grep -E "Supported codecs:.* ${codec}( |$)" >/dev/null ||
    { echo "ERROR: filter_units for ${codec} is missing" >&2; exit 1; }
done
for decoder in h264 hevc; do
  ./ffmpeg -hide_banner -h "decoder=${decoder}" | grep 'Supported hardware devices:.*videotoolbox' >/dev/null ||
    { echo "ERROR: VideoToolbox decoding for ${decoder} is missing" >&2; exit 1; }
done
./ffmpeg -hide_banner -filters | grep ' scale_vt ' >/dev/null || { echo "ERROR: scale_vt is missing" >&2; exit 1; }
# Web Sharing's H.264 fallback tone-maps HDR to SDR with these (src/main/hdr-tonemap.ts).
for filter in lutrgb colorchannelmixer; do
  ./ffmpeg -hide_banner -filters | grep " ${filter} " >/dev/null || { echo "ERROR: ${filter} is missing" >&2; exit 1; }
done
x265_formats="$(./ffmpeg -hide_banner -h encoder=libx265 | grep 'Supported pixel formats')"
for fmt in yuv420p10le yuv420p12le; do
  grep -q "${fmt}" <<< "${x265_formats}" || { echo "ERROR: libx265 lacks ${fmt} (multilib link failed)" >&2; exit 1; }
done

cp -f ffmpeg "${OUT_DIR}/ffmpeg"
cp -f ffprobe "${OUT_DIR}/ffprobe"

{
  echo "FFmpeg: ${FFMPEG_VERSION}"
  echo "Source: ${FFMPEG_URL}"
  echo "SHA-256: ${FFMPEG_SHA256}"
  echo "License: GPL-3.0-only"
  echo "Toolchain: $(${CC} --version | head -n 1), macOS SDK $(xcrun --show-sdk-version), minimum macOS ${MACOS_MIN}"
  echo "Changes: subtitle length fix in movenc.c (see build-mac-ffmpeg.sh)"
  echo "Hardening: stack protector, FORTIFY_SOURCE, PIE, static codec libraries"
  echo "libx264: $(pkgconf --modversion x264) (${X264_URL}, SHA-256 ${X264_SHA256})"
  echo "libx265: $(pkgconf --modversion x265) (${X265_URL}, SHA-256 ${X265_SHA256})"
  echo "libdav1d: $(pkgconf --modversion dav1d) (${DAV1D_URL}, SHA-256 ${DAV1D_SHA256})"
  echo "zlib: macOS system libz"
  echo "VideoToolbox: macOS system framework"
} > "${OUT_DIR}/FFMPEG-PROVENANCE.txt"

echo "Built minimal FFmpeg ${FFMPEG_VERSION} into ${OUT_DIR}"
ls -lh "${OUT_DIR}/ffmpeg" "${OUT_DIR}/ffprobe"

#!/usr/bin/env bash
set -euo pipefail

# Reproducible build of minimal static Windows x64 ffmpeg.exe and ffprobe.exe for Lumex.
# Runs under MSYS2 CLANG64 (both locally and on GitHub Actions windows-latest) so the
# resulting binaries are compiled with Control Flow Guard (-mguard=cf) and CET shadow
# stack compatibility (-fcf-protection=full + -Wl,-Xlink=-cetcompat).
# License: GPL-3.0-only (matching app/package.json; enables libx264 and libx265).

FFMPEG_VERSION="9.1"
FFMPEG_TARBALL="ffmpeg-${FFMPEG_VERSION}.tar.xz"
FFMPEG_URL="https://ffmpeg.org/releases/${FFMPEG_TARBALL}"
FFMPEG_SHA256="1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
OUT_DIR="${LUMEX_FFMPEG_OUT_DIR:-${APP_ROOT}/resources-bin}"
WORK_DIR="${LUMEX_FFMPEG_WORK_DIR:-${APP_ROOT}/.tmp-ffmpeg-build}"
CACHE_DIR="${LUMEX_FFMPEG_CACHE_DIR:-${WORK_DIR}/cache}"

export PATH="/clang64/bin:/usr/bin:${PATH}"

if [ ! -x /clang64/bin/clang ]; then
  echo "ERROR: /clang64/bin/clang not found; install MSYS2 CLANG64 clang + lld." >&2
  exit 1
fi

mkdir -p "${OUT_DIR}" "${WORK_DIR}" "${CACHE_DIR}"

ARCHIVE="${CACHE_DIR}/${FFMPEG_TARBALL}"
if [ ! -f "${ARCHIVE}" ]; then
  echo "Downloading ${FFMPEG_URL}..."
  curl -fL --retry 3 --retry-delay 2 -o "${ARCHIVE}.tmp" "${FFMPEG_URL}"
  mv "${ARCHIVE}.tmp" "${ARCHIVE}"
fi

ACTUAL_SHA256="$(sha256sum "${ARCHIVE}" | awk '{print tolower($1)}')"
if [ "${ACTUAL_SHA256}" != "${FFMPEG_SHA256}" ]; then
  echo "SHA-256 mismatch for ${ARCHIVE}: got ${ACTUAL_SHA256}, expected ${FFMPEG_SHA256}" >&2
  exit 1
fi

SRC_DIR="${WORK_DIR}/ffmpeg-${FFMPEG_VERSION}"
BUILD_DIR="${WORK_DIR}/build-${FFMPEG_VERSION}"

if [ ! -d "${SRC_DIR}" ]; then
  echo "Extracting ${FFMPEG_TARBALL}..."
  tar -xf "${ARCHIVE}" -C "${WORK_DIR}"
fi

# FFmpeg stretches a subtitle that is showing when a fragment closes up to the next queued one, so it
# would stay on screen through the pause between them. Subtitles already carry their real length.
MOVENC="${SRC_DIR}/libavformat/movenc.c"
sed -i 's/if (!track->end_reliable) {/if (!track->end_reliable \&\& track->par->codec_type != AVMEDIA_TYPE_SUBTITLE) {/' "${MOVENC}"
[ "$(grep -c 'end_reliable && track->par->codec_type != AVMEDIA_TYPE_SUBTITLE' "${MOVENC}")" = 1 ] ||
  { echo "ERROR: could not apply the subtitle length fix to movenc.c" >&2; exit 1; }

rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

# Wrap pkg-config to always force --static resolution against CLANG64 static archives.
PKG_WRAPPER="${BUILD_DIR}/pkg-config-static.sh"
cat > "${PKG_WRAPPER}" <<'EOF'
#!/usr/bin/env bash
/clang64/bin/pkg-config --static "$@"
EOF
chmod +x "${PKG_WRAPPER}"

cd "${BUILD_DIR}"

echo "Configuring minimal FFmpeg ${FFMPEG_VERSION} (CLANG64, CFG + CETCOMPAT)..."
if ! "${SRC_DIR}/configure" \
  --arch=x86_64 \
  --target-os=mingw32 \
  --cc=clang \
  --cxx=clang++ \
  --ld=clang \
  --ar=llvm-ar \
  --nm=llvm-nm \
  --ranlib=llvm-ranlib \
  --strip=llvm-strip \
  --pkg-config="${PKG_WRAPPER}" \
  --extra-cflags="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2 -mguard=cf -fcf-protection=full" \
  --extra-ldflags="-static -Wl,--dynamicbase -Wl,--high-entropy-va -Wl,--nxcompat -Wl,--guard-cf -Wl,-Xlink=-cetcompat" \
  --extra-libs="-lpthread -lm -lc++ -lunwind" \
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
  --enable-ffnvcodec \
  --enable-cuda-llvm \
  --enable-nvenc \
  --enable-nvdec \
  --enable-hwaccel=h264_nvdec,hevc_nvdec \
  --enable-protocol=file,pipe,fd \
  --enable-demuxer=matroska,mov,avi,asf,mpegts,rawvideo \
  --enable-muxer=matroska,mp4,mpegts,rawvideo,null,srt,pcm_s16le \
  --enable-decoder=h264,hevc,libdav1d,vp9,vp8,mpeg2video,mpeg4,vc1,rawvideo,aac,ac3,eac3,dca,truehd,mlp,flac,opus,vorbis,mp3,mp2,alac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_u8,subrip,srt,ass,ssa,webvtt,movtext,pgssub,dvdsub,dvbsub \
  --enable-encoder=hevc_nvenc,h264_nvenc,libx264,libx265,rawvideo,aac,ac3,flac,pcm_s16le,subrip,srt \
  --enable-parser=h264,hevc,av1,vp9,vp8,mpegvideo,mpeg4video,vc1,aac,aac_latm,ac3,dca,mlp,flac,opus,vorbis,mpegaudio \
  --enable-bsf=aac_adtstoasc,av1_metadata,extract_extradata,filter_units,h264_metadata,h264_mp4toannexb,hevc_metadata,hevc_mp4toannexb,vp9_superframe,vp9_superframe_split,null \
  --enable-filter=pad,fps,setparams,scale,scale_cuda,overlay,hwdownload,format,lutrgb,colorchannelmixer,aformat,aresample,null,anull,buffersink,abuffersink,buffer,abuffer,fifo,afifo,copy,acopy; then
  echo "FFmpeg configure failed; tail of ffbuild/config.log:" >&2
  tail -n 60 ffbuild/config.log >&2 || true
  exit 1
fi

# Drop shell32 (CommandLineToArgvW) so neither binary transitively loads USER32/GDI32
# and both run under WIN32K_SYSTEM_CALL_DISABLE. Workers only receive ASCII CLI flags
# and inherited fd:/pipe: handles, never user file paths.
sed -i 's/#define HAVE_COMMANDLINETOARGVW 1/#define HAVE_COMMANDLINETOARGVW 0/' config.h
sed -i 's/-lshell32//g' ffbuild/config.mak

JOBS="$(nproc 2>/dev/null || echo 4)"
echo "Building FFmpeg ${FFMPEG_VERSION} with ${JOBS} jobs..."
make -j"${JOBS}" ffmpeg.exe ffprobe.exe

llvm-strip --strip-unneeded ffmpeg.exe ffprobe.exe

# Check compiled support without requiring an NVIDIA driver on the build host.
for decoder in h264 hevc; do
  ./ffmpeg.exe -hide_banner -h "decoder=${decoder}" 2>&1 | grep 'Supported hardware devices:.*cuda' >/dev/null ||
    { echo "ERROR: NVDEC for ${decoder} is missing" >&2; exit 1; }
done
./ffmpeg.exe -hide_banner -filters 2>&1 | grep ' hwdownload ' >/dev/null ||
  { echo "ERROR: hwdownload is missing" >&2; exit 1; }
# Web Sharing uses the first two filters for HDR tone mapping and scale_cuda for GPU resizing.
for filter in lutrgb colorchannelmixer scale_cuda; do
  ./ffmpeg.exe -hide_banner -filters 2>&1 | grep " ${filter} " >/dev/null ||
    { echo "ERROR: ${filter} is missing" >&2; exit 1; }
done
# Web Sharing's lossless audio path (?sound=flac, src/main/flac-support.ts).
./ffmpeg.exe -hide_banner -encoders 2>&1 | grep -E '^ *A\S* +flac ' >/dev/null ||
  { echo "ERROR: flac encoder is missing" >&2; exit 1; }
# Raw PCM clips for spoken-language detection (src/main/track-detect.ts).
./ffmpeg.exe -hide_banner -h muxer=s16le 2>&1 | grep '^Muxer s16le' >/dev/null &&
  ./ffmpeg.exe -hide_banner -encoders 2>&1 | grep -E '^ *A\S* +pcm_s16le ' >/dev/null ||
  { echo "ERROR: raw PCM output (pcm_s16le, s16le) is missing" >&2; exit 1; }
# Removes NAL units from copied video; the app does not use it yet. filter_units handles H.264 and
# HEVC only when h264_metadata and hevc_metadata are enabled too, so check the codecs, not just the name.
for codec in h264 hevc; do
  ./ffmpeg.exe -hide_banner -h bsf=filter_units 2>&1 | grep -E "Supported codecs:.* ${codec}( |$)" >/dev/null ||
    { echo "ERROR: filter_units for ${codec} is missing" >&2; exit 1; }
done

# Verify zero GUI, network, or external MinGW runtime DLL imports, and confirm
# CFG (GUARD_CF) + CET shadow-stack compatibility (CET_COMPAT) PE metadata.
# advapi32.dll (RegOpenKeyExA) and bcrypt.dll (BCryptGenRandom) are non-GUI system DLLs.
FORBIDDEN_IMPORTS='user32\.dll|gdi32\.dll|ws2_32\.dll|winmm\.dll|ole32\.dll|shell32\.dll|avicap32\.dll|sdl2|libgcc|libstdc\+\+|libc\+\+|libunwind|libwinpthread|libx264|libx265|libdav1d|zlib1'
for bin in ffmpeg.exe ffprobe.exe; do
  imports="$(llvm-objdump -p "${bin}" | awk '/DLL Name:/ {print tolower($3)}')"
  echo "Imports for ${bin}:"
  printf '  %s\n' ${imports}
  if printf '%s\n' "${imports}" | grep -Eq "${FORBIDDEN_IMPORTS}"; then
    echo "ERROR: ${bin} imports a forbidden DLL!" >&2
    exit 1
  fi
  pe_headers="$(llvm-readobj --file-headers --coff-debug-directory "${bin}")"
  if ! grep -Fq 'IMAGE_DLL_CHARACTERISTICS_GUARD_CF' <<< "${pe_headers}"; then
    echo "ERROR: ${bin} is missing IMAGE_DLL_CHARACTERISTICS_GUARD_CF!" >&2
    exit 1
  fi
  if ! grep -Fq 'IMAGE_DLL_CHARACTERISTICS_EX_CET_COMPAT' <<< "${pe_headers}"; then
    echo "ERROR: ${bin} is missing IMAGE_DLL_CHARACTERISTICS_EX_CET_COMPAT!" >&2
    exit 1
  fi
done

cp -f ffmpeg.exe "${OUT_DIR}/ffmpeg.exe"
cp -f ffprobe.exe "${OUT_DIR}/ffprobe.exe"

{
  echo "FFmpeg: ${FFMPEG_VERSION}"
  echo "Source: ${FFMPEG_URL}"
  echo "SHA-256: ${FFMPEG_SHA256}"
  echo "Changes: subtitle length fix in movenc.c (see build-windows-ffmpeg.sh)"
  echo "License: GPL-3.0-only"
  echo "Toolchain: MSYS2 CLANG64 ($(clang --version | head -n 1))"
  echo "Hardening: CFG, CETCOMPAT, DEP, HighEntropyASLR"
  echo "libx264: $(/clang64/bin/pkg-config --modversion x264)"
  echo "libx265: $(/clang64/bin/pkg-config --modversion x265)"
  echo "libdav1d: $(/clang64/bin/pkg-config --modversion dav1d)"
  echo "zlib: $(/clang64/bin/pkg-config --modversion zlib)"
  echo "ffnvcodec: $(/clang64/bin/pkg-config --modversion ffnvcodec)"
} > "${OUT_DIR}/FFMPEG-PROVENANCE.txt"

echo "Built minimal FFmpeg ${FFMPEG_VERSION} into ${OUT_DIR}"
ls -lh "${OUT_DIR}/ffmpeg.exe" "${OUT_DIR}/ffprobe.exe"

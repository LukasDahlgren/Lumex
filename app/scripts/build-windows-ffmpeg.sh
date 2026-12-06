#!/usr/bin/env bash
set -euo pipefail

# Reproducible build of minimal static Windows x64 ffmpeg.exe and ffprobe.exe for Lumex.
# Runs under MSYS2 UCRT64 (both locally and on GitHub Actions windows-latest).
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

export PATH="/ucrt64/bin:/usr/bin:${PATH}"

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

rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

# MSYS2 x265.pc lists -lgcc_s in Libs.private, which breaks -static linking.
# Wrap pkg-config to force --static and drop -lgcc_s while keeping libgcc/libstdc++ static.
PKG_WRAPPER="${BUILD_DIR}/pkg-config-static.sh"
cat > "${PKG_WRAPPER}" <<'EOF'
#!/usr/bin/env bash
out="$(/ucrt64/bin/pkg-config --static "$@")"
status=$?
if [ $status -ne 0 ]; then
  exit $status
fi
printf '%s\n' "${out}" | sed -E 's/(^| )-lgcc_s( |$)/ /g'
EOF
chmod +x "${PKG_WRAPPER}"

cd "${BUILD_DIR}"

echo "Configuring minimal FFmpeg ${FFMPEG_VERSION}..."
"${SRC_DIR}/configure" \
  --arch=x86_64 \
  --target-os=mingw32 \
  --pkg-config="${PKG_WRAPPER}" \
  --extra-cflags="-O2 -fstack-protector-strong -D_FORTIFY_SOURCE=2" \
  --extra-ldflags="-static -static-libgcc -static-libstdc++ -Wl,--dynamicbase -Wl,--high-entropy-va -Wl,--nxcompat" \
  --extra-libs="-lpthread -lm -lstdc++ -lgcc -lgcc_eh" \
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
  --enable-nvenc \
  --enable-protocol=file,pipe,fd \
  --enable-demuxer=matroska,mov,avi,asf,mpegts,rawvideo \
  --enable-muxer=matroska,mp4,rawvideo,null,srt \
  --enable-decoder=h264,hevc,libdav1d,vp9,vp8,mpeg2video,mpeg4,vc1,rawvideo,aac,ac3,eac3,dca,truehd,mlp,flac,opus,vorbis,mp3,mp2,alac,pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_s32be,pcm_f32le,pcm_u8,subrip,srt,webvtt,movtext \
  --enable-encoder=hevc_nvenc,libx264,libx265,rawvideo,aac,ac3,subrip,srt \
  --enable-parser=h264,hevc,av1,vp9,vp8,mpegvideo,mpeg4video,vc1,aac,aac_latm,ac3,dca,mlp,flac,opus,vorbis,mpegaudio \
  --enable-bsf=aac_adtstoasc,av1_metadata,extract_extradata,h264_mp4toannexb,hevc_mp4toannexb,vp9_superframe,vp9_superframe_split,null \
  --enable-filter=pad,fps,setparams,scale,format,aformat,aresample,null,anull,buffersink,abuffersink,buffer,abuffer,fifo,afifo,copy,acopy

# Drop shell32 (CommandLineToArgvW) so neither binary transitively loads USER32/GDI32
# and both run under WIN32K_SYSTEM_CALL_DISABLE. Workers only receive ASCII CLI flags
# and inherited fd:/pipe: handles, never user file paths.
sed -i 's/#define HAVE_COMMANDLINETOARGVW 1/#define HAVE_COMMANDLINETOARGVW 0/' config.h
sed -i 's/-lshell32//g' ffbuild/config.mak

JOBS="$(nproc 2>/dev/null || echo 4)"
echo "Building FFmpeg ${FFMPEG_VERSION} with ${JOBS} jobs..."
make -j"${JOBS}" ffmpeg.exe ffprobe.exe

strip --strip-unneeded ffmpeg.exe ffprobe.exe

# Verify zero GUI, network, or external MinGW runtime DLL imports.
# advapi32.dll (RegOpenKeyExA) and bcrypt.dll (BCryptGenRandom) are non-GUI system DLLs.
FORBIDDEN_IMPORTS='user32\.dll|gdi32\.dll|ws2_32\.dll|winmm\.dll|ole32\.dll|shell32\.dll|avicap32\.dll|sdl2|libgcc|libstdc\+\+|libwinpthread|libx264|libx265|libdav1d|zlib1'
for bin in ffmpeg.exe ffprobe.exe; do
  imports="$(objdump -p "${bin}" | awk '/DLL Name:/ {print tolower($3)}')"
  echo "Imports for ${bin}:"
  printf '  %s\n' ${imports}
  if printf '%s\n' "${imports}" | grep -Eq "${FORBIDDEN_IMPORTS}"; then
    echo "ERROR: ${bin} imports a forbidden DLL!" >&2
    exit 1
  fi
done

cp -f ffmpeg.exe "${OUT_DIR}/ffmpeg.exe"
cp -f ffprobe.exe "${OUT_DIR}/ffprobe.exe"

{
  echo "FFmpeg: ${FFMPEG_VERSION}"
  echo "Source: ${FFMPEG_URL}"
  echo "SHA-256: ${FFMPEG_SHA256}"
  echo "License: GPL-3.0-only"
  echo "libx264: $(/ucrt64/bin/pkg-config --modversion x264)"
  echo "libx265: $(/ucrt64/bin/pkg-config --modversion x265)"
  echo "libdav1d: $(/ucrt64/bin/pkg-config --modversion dav1d)"
  echo "zlib: $(/ucrt64/bin/pkg-config --modversion zlib)"
  echo "ffnvcodec: $(/ucrt64/bin/pkg-config --modversion ffnvcodec)"
} > "${OUT_DIR}/FFMPEG-PROVENANCE.txt"

echo "Built minimal FFmpeg ${FFMPEG_VERSION} into ${OUT_DIR}"
ls -lh "${OUT_DIR}/ffmpeg.exe" "${OUT_DIR}/ffprobe.exe"

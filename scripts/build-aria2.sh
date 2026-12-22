#!/usr/bin/env bash
set -euo pipefail

project=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
version=1.37.0
archive=aria2-$version.tar.xz
aria_url=https://github.com/aria2/aria2/releases/download/release-$version/$archive
aria_sha=60a420ad7085eb616cb6e2bdf0a7206d68ff3d37fb5a956dc44242eb2f79b66b
openssl_version=3.5.10
openssl_archive=openssl-$openssl_version.tar.gz
openssl_url=https://github.com/openssl/openssl/releases/download/openssl-$openssl_version/$openssl_archive
openssl_sha=809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03
build_jobs=${BUILD_JOBS:-4}

case "$(uname -s)" in
  Linux) platform=linux ;;
  Darwin) platform=darwin ;;
  MINGW64*|UCRT64*) platform=win32 ;;
  *) printf '%s\n' 'Use Linux, macOS, or a Windows MSYS2 UCRT64 shell.' >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64|amd64) arch=x64 ;;
  arm64|aarch64) arch=arm64 ;;
  *) printf '%s\n' 'Unsupported aria2 target architecture.' >&2; exit 1 ;;
esac
case "$platform-$arch" in
  win32-x64|linux-x64|darwin-x64|darwin-arm64) ;;
  *) printf 'Unsupported Book Haven package target: %s-%s\n' "$platform" "$arch" >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/downloads" "$work/aria2-src" "$work/bundle"

fetch() {
  local url=$1 hash=$2 path=$3 actual
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 --output "$path" "$url"
  if command -v sha256sum >/dev/null; then
    actual=$(sha256sum "$path")
  else
    actual=$(shasum -a 256 "$path")
  fi
  if [[ ${actual%% *} != "$hash" ]]; then
    printf 'Unexpected SHA-256 for %s\n' "$url" >&2
    exit 1
  fi
}

fetch "$aria_url" "$aria_sha" "$work/downloads/$archive"
tar -xf "$work/downloads/$archive" -C "$work/aria2-src" --strip-components=1

flags=(--enable-bittorrent --enable-ssl --disable-nls --disable-metalink --disable-websocket --disable-libaria2
  --without-libuv --without-gnutls --without-libnettle --without-libgmp --without-libgcrypt
  --without-sqlite3 --without-libxml2 --without-libexpat --without-libcares --without-libz
  --without-tcmalloc --without-jemalloc --without-libssh2)
executable=aria2c
export CXXFLAGS='-O2 -std=c++11'

case "$platform" in
  win32)
    executable=aria2c.exe
    flags+=(--host=x86_64-w64-mingw32 --with-wintls --without-appletls --without-openssl)
    export ARIA2_STATIC=yes CC=gcc CXX=g++ PKG_CONFIG=pkg-config
    ;;
  darwin)
    flags+=(--with-appletls --without-wintls --without-openssl)
    export MACOSX_DEPLOYMENT_TARGET=12.0
    ;;
  linux)
    fetch "$openssl_url" "$openssl_sha" "$work/downloads/$openssl_archive"
    mkdir "$work/openssl-src"
    tar -xf "$work/downloads/$openssl_archive" -C "$work/openssl-src" --strip-components=1
    (
      cd "$work/openssl-src"
      perl ./Configure linux-x86_64 no-shared no-module no-apps no-tests \
        --prefix="$work/openssl" --libdir=lib
      make -j"$build_jobs" build_libs
      make install_dev
    )
    export PKG_CONFIG_PATH="$work/openssl/lib/pkgconfig"
    # Only the platform C runtime is dynamic; OpenSSL and the C++ runtime are linked in.
    export LDFLAGS='-static-libgcc -static-libstdc++'
    flags+=(--with-openssl --without-appletls --without-wintls --with-ca-bundle=/etc/ssl/certs/ca-certificates.crt)
    cp -- "$work/downloads/$openssl_archive" "$work/bundle/"
    cp -- "$work/openssl-src/LICENSE.txt" "$work/bundle/LICENSE.OpenSSL"
    ;;
esac

(
  cd "$work/aria2-src"
  ./configure "${flags[@]}"
  make -j"$build_jobs"
)
install -m 755 "$work/aria2-src/src/$executable" "$work/bundle/$executable"
strip "$work/bundle/$executable"
cp -- "$work/aria2-src/COPYING" "$work/downloads/$archive" "$work/bundle/"
cp -- "$project/scripts/build-aria2.sh" "$work/bundle/"
{
  printf 'aria2 %s (GPL-2.0-or-later); this directory includes the corresponding upstream source and build recipe.\n' "$version"
  printf '%s\nSHA-256: %s\n' "$aria_url" "$aria_sha"
  if [[ $platform == linux ]]; then
    printf '\nOpenSSL %s (Apache-2.0, used under aria2’s OpenSSL linking exception):\n' "$openssl_version"
    printf '%s\nSHA-256: %s\n' "$openssl_url" "$openssl_sha"
    cp -- "$work/aria2-src/LICENSE.OpenSSL" "$work/bundle/aria2-OpenSSL-exception.txt"
  fi
} > "$work/bundle/SOURCES.txt"

report=$("$work/bundle/$executable" --version)
printf '%s\n' "$report"
[[ $report == *"aria2 version $version"* ]]
features=$(printf '%s\n' "$report" | grep '^Enabled Features:')
[[ $features == *BitTorrent* && $features == *HTTPS* ]]

# Copy only our checked build into the known, ignored package staging directory.
output="$project/.local/aria2-bundle/$platform-$arch"
mkdir -p -- "$(dirname -- "$output")"
if [[ -e $output || -L $output ]]; then
  printf 'Bundle staging directory already exists: %s\nMove it aside before rebuilding.\n' "$output" >&2
  exit 1
fi
mv -- "$work/bundle" "$output"

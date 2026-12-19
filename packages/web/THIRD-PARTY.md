# Third-party programs the media entry runs

`@waifucave/clover-web/media` **ships no programs.** Its video half can start three programs of other projects, each as a
**separate program started by command line with an argument list** (never a shell), at the paths the host passes
(`VideoOptions.programs`): yt-dlp, deno, and ffmpeg with ffprobe. This package never carries, downloads or looks for them;
without them the answer is that the video tools aren't installed. None is linked into this package or loaded into its
process, so this package's own licence (MIT) is unchanged by them. A host that distributes the programs carries each one's
licence text and points to its source.

The notes below describe the builds MOSS (the first host of this code) distributes in its installers, staged by its release
and pinned by SHA-256. They are kept as a reference for any host that carries the same builds. What follows was read from the
projects' own files at the tags named (text only, through the GitHub API; Deno's crates' licence fields from crates.io's public
JSON), on 2026-12-11 to 2026-12-14. MOSS's installer carries the texts of the programs it carries: `licenses/GPL-3.0.txt` (the
GNU General Public License, version 3), `licenses/yt-dlp/THIRD_PARTY_LICENSES.txt` and `licenses/pyinstaller/COPYING.txt`
(fetched with yt-dlp, from the pinned tags below), `licenses/deno-notices.txt` (made on CI from the sources, below) and each
moss-ffmpeg archive's own files beside `ffmpeg`.

## yt-dlp 2026.12.06 (the standalone builds)

yt-dlp is a separate program that a host starts by command line through this package, and this package's own licence is
unchanged by it. The standalone builds MOSS carries are **GPLv3+ as a whole**.

- Version: **2026.12.06**. Source: <https://github.com/yt-dlp/yt-dlp/tree/2026.12.06>. Release: <https://github.com/yt-dlp/yt-dlp/releases/tag/2026.12.06>
  (the four files MOSS carries, one per system, are that release's `yt-dlp_macos`, `yt-dlp_linux`, `yt-dlp_linux_aarch64` and `yt-dlp.exe`, each checked against its SHA-256 when the release stages it).
  yt-dlp's own code is **Unlicense** (public domain). Its build list at the tag (`bundle/requirements/*.txt`, `.github/workflows/build.yml`): Python 3.14,
  PyInstaller 6.22.3, mutagen 1.48.1, certifi 2026.11.20, requests 2.34.2, urllib3 2.8.0, websockets 17.4, curl-cffi 0.17.0 (Linux).
- Why GPLv3+: the executables are PyInstaller bundles (`bundle/pyinstaller.py`, which adds `THIRD_PARTY_LICENSES.txt` to each). The
  README's Licensing section says: "the PyInstaller-bundled executables include GPLv3+ licensed code, and as such the
  combined work is licensed under GPLv3+". The full text of the GNU General Public License version 3 is carried as `licenses/GPL-3.0.txt`.
  MOSS distributes the program unmodified, as a separate file, beside its licence texts; the source is pointed to next to the download (the release page) and here.
- Corresponding Source: yt-dlp's source is at the tag above. The libraries packed into each build have their own source pages, listed below with their licences.
  The bundle's own file says its maintainers will provide the source of the bundled components if it cannot be obtained (maintainers@yt-dlp.org).
- PyInstaller packs the program. Its bootloader is **GPL-2.0-or-later with the bootloader exception**, which lets a program it packs be licensed otherwise; its own
  `COPYING.txt` at v6.22.3 travels as `licenses/pyinstaller/COPYING.txt`. Source: <https://github.com/pyinstaller/pyinstaller/tree/v6.22.3>.

### What each build packs, with its licence and its source

The names and licences are those of the file `THIRD_PARTY_LICENSES.txt` at the tag (`licenses/yt-dlp/THIRD_PARTY_LICENSES.txt` in the app holds each licence's full text);
the links are each project's own source page. CI prints, from the staged file of each system, the components that file lists and the archive's libraries
(`scripts/release/yt-dlp-contents.sh`), so this list is read against the file again on every release check.

**Every build (macOS, Windows, Linux x64 and Linux arm64)**

| Component | Licence | Source |
|---|---|---|
| PyInstaller bootloader | GPL-2.0-or-later with the bootloader exception | <https://github.com/pyinstaller/pyinstaller/tree/v6.22.3> |
| Python 3.14 | PSF-2.0 | <https://github.com/python/cpython> |
| mutagen 1.48.1 | **GPL-2.0-or-later** | <https://github.com/quodlibet/mutagen> |
| certifi 2026.11.20 | **MPL-2.0** | <https://github.com/certifi/python-certifi> |
| bzip2 | bzip2-1.0.6 | <https://sourceware.org/bzip2/> |
| SQLite | public domain | <https://sqlite.org/src> |
| liblzma (xz) | 0BSD | <https://github.com/tukaani-project/xz> |
| mpdecimal | BSD-2-Clause | <https://www.bytereef.org/mpdecimal/> |
| zlib | zlib | <https://github.com/madler/zlib> |
| Expat | MIT | <https://github.com/libexpat/libexpat> |
| libffi | MIT | <https://github.com/libffi/libffi> |
| brotli | MIT | <https://github.com/google/brotli> |
| PyCryptodome | public domain and BSD-2-Clause | <https://github.com/Legrandin/pycryptodome> |
| requests 2.34.2 | Apache-2.0 | <https://github.com/psf/requests> |
| charset-normalizer | MIT | <https://github.com/jawah/charset_normalizer> |
| idna | BSD-3-Clause | <https://github.com/kjd/idna> |
| urllib3 2.8.0 | MIT | <https://github.com/urllib3/urllib3> |
| websockets 17.4 | BSD-3-Clause | <https://github.com/python-websockets/websockets> |
| yt-dlp-ejs (with Meriyah, ISC, and Astring, MIT) | Unlicense (bundling MIT and ISC code) | <https://github.com/yt-dlp/ejs>, <https://github.com/meriyah/meriyah>, <https://github.com/davidbonnet/astring> |

**Every build except `yt-dlp_x86.exe`** (so all four MOSS carries): curl-impersonate (MIT, <https://github.com/lexiforest/curl-impersonate>), curl (curl licence,
<https://github.com/curl/curl>), BoringSSL (Apache-2.0, <https://boringssl.googlesource.com/boringssl>), c-ares (MIT, <https://github.com/c-ares/c-ares>),
nghttp2 (MIT, <https://github.com/nghttp2/nghttp2>), ngtcp2 and nghttp3 (MIT, <https://github.com/ngtcp2/ngtcp2>, <https://github.com/ngtcp2/nghttp3>),
zstd (BSD-3-Clause, <https://github.com/facebook/zstd>), curl_cffi (MIT, <https://github.com/lexiforest/curl_cffi>), Tornado (Apache-2.0, <https://github.com/tornadoweb/tornado>),
httpx (BSD-3-Clause, <https://github.com/encode/httpx>), cffi (MIT-0, <https://github.com/python-cffi/cffi>) and pycparser (BSD-3-Clause, <https://github.com/eliben/pycparser>).

**macOS and Linux**: ncurses (X11-style licence, <https://invisible-island.net/ncurses/>).

**macOS only (`yt-dlp_macos`)**: the `readline` module of Python links **Apple's libedit** (`/usr/lib/libedit.3.dylib`, part of macOS; the module's strings read "EditLine" and "libedit", none "GNU Readline"), so GNU Readline is not in the macOS build. Read from the staged file on CI (run 49412840615, `scripts/release/yt-dlp-contents.sh`).

**Linux only (`yt-dlp_linux`, `yt-dlp_linux_aarch64`)**

| Component | Licence | Source |
|---|---|---|
| GNU Readline | **GPL-3.0-or-later** | <https://tiswww.case.edu/php/chet/readline/rltop.html> |
| libstdc++ and libgcc | **GPL-3.0 with the GCC runtime exception** | <https://gcc.gnu.org/git.html> |
| libintl (gettext) | **LGPL-2.1-or-later** | <https://www.gnu.org/software/gettext/> |
| libidn2 (with its Unicode data files) | **LGPL-3.0-or-later** | <https://gitlab.com/libidn/libidn2> |
| libunistring | **LGPL-3.0-or-later** | <https://www.gnu.org/software/libunistring/> |
| libuuid (util-linux) | BSD-3-Clause | <https://github.com/util-linux/util-linux> |
| SecretStorage | BSD-3-Clause | <https://github.com/mitya57/secretstorage> |
| cryptography | Apache-2.0 | <https://github.com/pyca/cryptography> |
| Jeepney | MIT | <https://gitlab.com/takluyver/jeepney> |

**Windows only (`yt-dlp.exe`)**: OpenSSL 3.0+ (Apache-2.0, <https://github.com/openssl/openssl>) and "Microsoft Distributable Code" (the Visual C++ runtime
libraries, under Microsoft's redistribution terms in the licence file, "only included in Windows builds"; Microsoft publishes no source for them).

Nothing here is GPL code of this package's own, and none of it is linked into this package or into MOSS. The LGPL libraries are shared libraries inside the Linux executables; the LGPL asks
that the person be able to replace them, which the PyInstaller bundle's own source offer (above) covers.

- yt-dlp needs a JavaScript runtime for YouTube's player code, and its `yt-dlp-ejs` component (Unlicense, bundling MIT
  and ISC code); the README lists both as highly recommended dependencies. Its `--remote-components` option says it "is
  currently not needed if you are using an official executable", and that no remote components are allowed by default,
  so the official executables carry the solver and fetch nothing.

## Deno 2.9.9 (the JavaScript runtime)

- Source: <https://github.com/denoland/deno/tree/v2.9.9>. Licence: **MIT**, "Copyright 2018-2026 the Deno authors"
  (`LICENSE.md` at the tag). One executable per platform from the release's `deno-<target>.zip` files, which hold the program alone: Deno publishes
  no third-party notices file for it.
- The program statically links its Rust crates (1128 packages in its `Cargo.lock`, 1047 of them from crates.io) and the V8 engine with the libraries V8
  carries. The licence fields of those 1047 crates, read from crates.io: MIT and Apache-2.0 (alone or as a choice, with or without the LLVM exception),
  BSD-2-Clause, BSD-3-Clause, ISC, Zlib, Unicode-3.0, 0BSD, CC0-1.0, Unlicense, bzip2-1.0.6, BSL-1.0 (which asks no notice in binary form),
  CDLA-Permissive-2.0 (webpki-roots' CA data), MIT-0, BSD-1-Clause, and **MPL-2.0** for five crates: `cooked-waker`, `cssparser`, `cssparser-macros`,
  `dtoa-short` and `smartstring` (MPL-2.0+). `libuv-sys-lite` is marked "non-standard" there (libuv's own permissive licences). No crate is GPL or
  LGPL-only (`r-efi` offers LGPL-2.1-or-later only as one of three choices beside MIT and Apache-2.0).
- What MOSS's installer carries: `licenses/deno-notices.txt`, made on CI from the sources at the pinned tags by `scripts/release/deno-notices.ts`
  (run through `.github/workflows/deno-notices.yml`, and committed): Deno's own MIT text; a paragraph naming the five MPL-2.0 crates with their
  crates.io source (the Source Code Form the MPL-2.0 asks to be made available; the crates are linked unmodified); the licence texts of V8 and of
  the libraries V8 links (ICU, abseil, libc++ and the others of the `v8` crate's repository), each printed once with the folders that carry it; and
  every crate's licence text once, with the crates that carry it and their copyright lines as the crates themselves print them. It lists Cargo.lock's
  crates for every platform, so it names a few that one platform's binary does not link.
- What the generated file found beyond the crates: V8 carries ICU (Unicode-3.0 and the ICU licence's other parts), abseil, libc++ and libc++abi and libunwind and llvm-libc
  (Apache-2.0 with the LLVM exception), highway, simdutf, dragonbox and fast_float (Apache-2.0, MIT or Boost), fp16 (MIT), and its own BSD-3-Clause texts
  (`LICENSE.v8`, `LICENSE.fdlibm`, `LICENSE.strongtalk` and the `third_party` folders'). One text is more than a notice: **partition_alloc's `apple_apsl/LICENSE` is the Apple Public Source License 2.0**
  (a file-level copyleft; it covers Apple's files in that folder, whose source is in the `v8` crate's repository named in
  `licenses/deno-notices.txt`; whether this build links them is not shown by the licence texts, and nobody here changed them). 112 of the 1047 crates ship no
  licence file at all (their `license` field is all they say, listed at the end of the notices file: permissive, MIT or Apache-2.0 or the like).
- yt-dlp is given the program's path with `--js-runtimes deno:<path>`; the program is started by command line, never linked into this package or into MOSS.

## moss-ffmpeg v9.1-moss.1 (ffmpeg and ffprobe)

- Source: <https://github.com/waifucave/moss-ffmpeg> (build scripts, configure line, workflow) building FFmpeg 9.1 from
  the official, signature-checked source tarball. Licence: **LGPL-2.1-or-later**: the configure line never uses
  `--enable-gpl`, `--enable-nonfree` or `--enable-version3` (`flags/configure-flags.txt`; a row of its build checks
  this on every run).
- Remux only: no encoders, no filters, no network protocols (`--disable-network`), and the `aac` decoder for stream
  parameters alone. This is why yt-dlp is run with `--downloader native`, and why audio-only keeps the site's own audio
  format.
- Each archive holds `ffmpeg`, `ffprobe`, `LICENSE.LGPL-2.1`, `THIRD-PARTY.txt` (musl, zlib and libgcc on Linux; the
  mingw-w64 runtime, zlib and libgcc on Windows; nothing beyond the system on macOS), `CONFIGURE.txt` and `SOURCE.txt`
  (the source link and its SHA-256).

## What is not here

This file covers the programs. The engine code ported into `src/media/extract` is from
[`yanlingLabs/video-extract-mcp`](https://github.com/yanlingLabs/video-extract-mcp), MIT, copyright yanlingLabs 2026
(`LICENSE`).

#!/bin/sh
# Builds the one git the realm server and realm-historian images run, into
# /opt/git, from a pinned release tarball checked against its SHA-256.
# realm-historian writes each realm's commit-graph and the realm server reads
# it, so both images build git with this script, in a stage of their own,
# and copy /opt/git into the final image.
#
# Debian's git is too old for history reads: bookworm ships 2.39. Git uses the
# commit-graph's changed-path Bloom filters for a `git log` with several path
# filters only from 2.51, and writes version 2 filters, which hash non-ASCII
# paths the same way on every build and CPU, only from 2.46. This image now
# owns git's security updates: bump GIT_VERSION and GIT_SHA256 together, from
# https://mirrors.edge.kernel.org/pub/software/scm/git/sha256sums.asc.
#
# The build keeps HTTPS transport, which the realm server's deploy uses to
# clone the catalog, and leaves out what neither image uses: Perl, Python,
# OpenSSL (only `git imap-send` uses it), Tcl/Tk and translations. It leaves
# out git's optional Rust code too, which needs Cargo to build; git plans to
# require it from 3.0. The final image needs libcurl4 at runtime.

set -eu

GIT_VERSION=2.56.1
GIT_SHA256=f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f
PREFIX=/opt/git

apt-get update
apt-get install -y --no-install-recommends \
  ca-certificates curl xz-utils make gcc libc6-dev \
  libcurl4-openssl-dev zlib1g-dev

cd /tmp
curl -fsSLo git.tar.xz \
  "https://mirrors.edge.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz"
echo "${GIT_SHA256}  git.tar.xz" | sha256sum -c -
tar -xJf git.tar.xz
cd "git-${GIT_VERSION}"

# Built-ins are installed as symlinks rather than hard links, which a COPY
# from this stage would turn into a full copy of the binary each.
make -j"$(nproc)" prefix="$PREFIX" \
  NO_PERL=YesPlease NO_PYTHON=YesPlease NO_TCLTK=YesPlease \
  NO_GETTEXT=YesPlease NO_EXPAT=YesPlease NO_OPENSSL=YesPlease NO_RUST=YesPlease \
  INSTALL_SYMLINKS=YesPlease SKIP_DASHED_BUILT_INS=YesPlease \
  install

# Check what the history reads depend on rather than trust the version
# number: a `git log` with two path filters, reading only version 2 filters,
# must use the commit-graph's Bloom filters. Git reports a "bloom"
# "statistics" event to trace2 only when it did.
git="$PREFIX/bin/git"
"$git" --version
repo=$(mktemp -d)
cd "$repo"
"$git" init -q
for name in a b c; do echo "$name" >"$name"; done
"$git" add a b c
"$git" -c user.name=check -c user.email=check commit -qm one
echo changed >c
"$git" -c user.name=check -c user.email=check commit -qam two
"$git" -c commitGraph.changedPathsVersion=2 \
  commit-graph write --reachable --changed-paths --no-progress
GIT_TRACE2_EVENT="$repo/trace.json" \
  "$git" -c commitGraph.changedPathsVersion=2 log --format=%H -- a b >/dev/null
grep -q '"category":"bloom","key":"statistics"' "$repo/trace.json" || {
  echo "git $GIT_VERSION did not use version 2 Bloom filters with two path filters" >&2
  exit 1
}
echo "git $GIT_VERSION uses version 2 Bloom filters with several path filters"

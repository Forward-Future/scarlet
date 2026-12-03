#!/bin/sh
# Installs a Scarlet update, as root (`apt_install` in release_updates.rs): the package on standard input, whose SHA-256
# is the first argument. It is checked in a folder only root can change, so what was checked is what gets installed.
set -eu
dir=$(mktemp -d /tmp/scarlet-update.XXXXXXXXXX)
trap 'rm -rf "$dir"' EXIT
trap 'exit 1' HUP INT TERM
# apt installs a local package only from a path that ends in .deb.
deb="$dir/scarlet-update.deb"
cat > "$deb"
if [ "$(sha256sum < "$deb" | cut -c 1-64)" != "$1" ]; then
  echo "The update changed after Scarlet checked it." >&2
  exit 1
fi
# apt, so a release that needs a system package this one didn't gets it (the updater's own `dpkg -i` would leave it half
# installed). The package's AppArmor profile is Scarlet's own, so a newer one replaces it without a question nobody is
# there to answer.
/usr/bin/apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confnew "$deb" < /dev/null

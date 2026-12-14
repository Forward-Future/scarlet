#!/bin/sh
# Installs a Scarlet update, as root (`linux_install` in release_updates.rs): the package on standard input, whose
# SHA-256 is the first argument and format (`deb` or `rpm`, defaulting to `deb`) is the second. It is checked in a
# folder only root can change, so what was checked is what gets installed.
set -eu
dir=$(mktemp -d /tmp/scarlet-update.XXXXXXXXXX)
trap 'rm -rf "$dir"' EXIT
trap 'exit 1' HUP INT TERM
format="${2:-deb}"
case "$format" in
  deb)
    # apt installs a local package only from a path that ends in .deb.
    pkg="$dir/scarlet-update.deb"
    cat > "$pkg"
    if [ "$(sha256sum < "$pkg" | cut -c 1-64)" != "$1" ]; then
      echo "The update changed after Scarlet checked it." >&2
      exit 1
    fi
    # apt, so a release that needs a system package this one didn't gets it (the updater's own `dpkg -i` would leave it half
    # installed). The package's AppArmor profile is Scarlet's own, so a newer one replaces it without a question nobody is
    # there to answer.
    /usr/bin/apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confnew "$pkg" < /dev/null
    ;;
  rpm)
    # dnf installs a local package only from a path that ends in .rpm.
    pkg="$dir/scarlet-update.rpm"
    cat > "$pkg"
    if [ "$(sha256sum < "$pkg" | cut -c 1-64)" != "$1" ]; then
      echo "The update changed after Scarlet checked it." >&2
      exit 1
    fi
    # dnf resolves any newly added system dependencies when upgrading Scarlet.
    if [ -x /usr/bin/dnf5 ]; then
      /usr/bin/dnf5 install -y "$pkg" < /dev/null
    else
      /usr/bin/dnf install -y "$pkg" < /dev/null
    fi
    ;;
  *)
    echo "Unsupported package format: $format" >&2
    exit 1
    ;;
esac

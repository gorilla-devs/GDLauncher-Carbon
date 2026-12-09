#!/bin/bash

# Runs after the deb or rpm is removed, and also on every update: rpm runs it
# after the new package has installed ($1 = 1 or more) and deb with
# "upgrade". Removing the command or the AppArmor profile then would take away
# what the new package has just set up.
case "$1" in
  upgrade|failed-upgrade|abort-install|abort-upgrade|disappear|[1-9]*) exit 0 ;;
esac

# Delete the link to the binary
if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '${executable}' '/opt/${sanitizedProductName}/${executable}'
    # Builds up to 2.0.40 registered /usr/bin/@gddesktop and never removed it.
    update-alternatives --remove '@gddesktop' '/opt/${sanitizedProductName}/@gddesktop' >/dev/null 2>&1 || true
else
    rm -f '/usr/bin/${executable}'
fi

APPARMOR_PROFILE_DEST='/etc/apparmor.d/${executable}'

# Remove and unload apparmor profile.
if [ -f "$APPARMOR_PROFILE_DEST" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$APPARMOR_PROFILE_DEST" || true
    fi
  fi
  rm -f "$APPARMOR_PROFILE_DEST"
fi

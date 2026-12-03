# Remove anyone-host

    sudo anyone-host uninstall

## What it asks

It asks every question first, before it changes anything, so you can still say no:

1. `Uninstall anyone-host?`
2. Whether to back up your site keys first. Type a full path that starts with `/` (for example
   `/root/anyone-site-keys.tar`), or press Enter, or type `n`, `no` or `skip`, to skip. Any other
   answer (such as `keys.tar` or `~/keys.tar`) is asked again once; if the second answer is not a
   full path either, no backup is made and uninstall says so. If the backup fails, uninstall
   stops before removing anything.
3. `Delete the site keys?` The keys **are** your address: without them, or a backup, the address
   is gone for good. The keys are deleted only if you answer **yes** and then type

       delete my keys

   exactly. Any other answer keeps them. Without a terminal (for example with `--yes` in a
   script) the keys are always kept, and no backup is offered.

## What it removes

In this order, so an interrupted uninstall can simply be run again:

1. The watchdog (its timer and service). A check in progress is stopped.
2. anyone-host's lines in `/etc/anon/anonrc` (the `# BEGIN anyone-host` ... `# END anyone-host`
   block). Everything else in that file stays. anon is restarted, so it stops serving the site.
3. anyone-host's nginx site. If setup turned off nginx's default site, it is turned back on.
4. The published copies in `/var/www/anyone-site`.
5. The keys in `/var/lib/anon/anyone-site`, only after the two confirmations above.
6. The settings in `/etc/anyone-host`, last, because they record what to put back.

Files that anyone-host did not write (a watchdog unit or nginx site with the same name, for
example) are left alone, with a warning.

## When anon rejects what is left of anonrc

After removing its block, uninstall asks anon to check the rest of `/etc/anon/anonrc`. If anon
rejects it (a problem that was already there, or one added since setup), uninstall:

- does **not** restart anon, so a running anon keeps working instead of failing to start;
- copies your original anonrc, from before anyone-host first changed it, to
  `/var/backups/anonrc.anyone-host.bak` (or, if that name is taken by an earlier uninstall, the
  same name with a date and time added), readable only by root. Why there: the settings folder
  where it was kept is about to be deleted, and `/etc/anon` belongs to the anon package;
- prints a `diff` command to compare it with the current file and a `cp` command to put it back;
- finishes everything else, and ends with "Done, with the warning above."

It **never restores that copy by itself**, because your current anonrc may hold changes you
made after setup that the old copy would lose. Compare first, then decide:

    sudo diff /var/backups/anonrc.anyone-host.bak /etc/anon/anonrc
    sudo cp /var/backups/anonrc.anyone-host.bak /etc/anon/anonrc
    sudo systemctl restart anon@default

## What it does not remove

These stay, so uninstalling anyone-host does not break anything else that uses them:

- **The `anon` and `nginx` packages.** anon keeps running as a plain client (with no site).
- **Your own files** in `/srv/anyone-site`, or any folder you published.
- **The program itself.**
- **Anyone's package source** `/etc/apt/sources.list.d/anon.list`, its key
  `/etc/apt/keyrings/anon.asc` and its pin `/etc/apt/preferences.d/anon.pref` (which lets that
  source supply only the anon packages), so `apt-get upgrade` keeps updating anon.
- **Your answer to the Anyone terms**, kept by the package system as `anon anon/terms`.
- **anon starting at boot** (`systemctl enable anon`).

To remove all of that too (first make sure you have a backup of your keys if you kept them:
purging the anon package can delete anon's folder `/var/lib/anon`, keys included):

    sudo systemctl disable --now anon
    sudo apt-get purge anon nginx
    sudo rm /etc/apt/sources.list.d/anon.list /etc/apt/keyrings/anon.asc /etc/apt/preferences.d/anon.pref
    sudo apt-get update
    echo PURGE | sudo debconf-communicate anon
    sudo rm /usr/local/bin/anyone-host

What each line does: stops anon and keeps it from starting at boot; removes both packages and their
settings (skip `nginx` if something else uses it); removes Anyone's package source, key and pin; tells
apt the source is gone; forgets your answer to the terms; removes the anyone-host program.

If you kept the keys (and did not remove anon's folder `/var/lib/anon`), running
`sudo anyone-host setup` later brings the same address back.

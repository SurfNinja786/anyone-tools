# Back up and restore your site keys

Your site's address is made from a secret key stored on the server in
`/var/lib/anon/anyone-site/`. **The key is the address.**

- If you lose it, the address is gone for good, and nobody can bring it back. You would have to
  start over with a new address and tell everyone.
- If someone copies it, they can run a site at your address and pretend to be you.

So: one backup, kept offline, never anywhere public.

## Make a backup (do this on day one)

    sudo anyone-host backup-keys /root/anyone-site-keys.tar

It first prints this warning:

> This backup IS your site's address. Anyone who gets it can run a site at your address and pretend to be you. Keep it offline (a USB stick or a password manager), never inside your site's folder, and never send it to anyone.

The file it writes can only be read by root. Copy it off the server to somewhere private and
offline, such as a USB stick or a password manager. From your own computer:

    scp root@your-server:/root/anyone-site-keys.tar .

Then delete the copy on the server, so a break-in on the server does not find it:

    sudo rm /root/anyone-site-keys.tar

Some rules it enforces, and why:

- **Never inside the site folder.** anyone-host refuses to save the backup in your site folder,
  in the published copies, in anon's own folder or in its settings folder, because some of those
  are public and uninstall deletes the others. It also refuses a folder that is a link to one of
  them. Please don't move it there yourself either: `publish` refuses key files it recognises,
  but it cannot recognise every form a backup can take.
- **Not in /tmp.** Folders such as `/tmp` are shared with other accounts or emptied at reboot.
  anyone-host saves there if you insist, but says to move the file.
- **USB sticks.** Many USB sticks use a file system (FAT) that cannot keep a file private.
  anyone-host saves the file anyway and tells you that anyone who can read the stick can read
  your keys. Keep the stick somewhere safe.
- **No overwriting.** If the file exists, it stops. Add `--force` to replace it.

## Restore on the same server

These are the same steps `backup-keys` prints after a backup:

    sudo systemctl stop anon@default
    sudo tar -C /var/lib/anon -xf '/root/anyone-site-keys.tar'
    sudo chown -R debian-anon:debian-anon /var/lib/anon/anyone-site
    sudo find /var/lib/anon/anyone-site -type d -exec chmod 700 {} +
    sudo find /var/lib/anon/anyone-site -type f -exec chmod 600 {} +
    sudo systemctl start anon@default

What each step does:

1. Stops anon, so it does not use the old keys while you replace them.
2. Unpacks the backup into anon's folder.
3. Gives the files back to `debian-anon`, the account anon runs as. anon refuses keys that belong
   to anyone else.
4. and 5. Make the folders and files readable only by that account. anon refuses keys that other
   accounts could read.
6. Starts anon again with the restored keys.

Then check:

    sudo anyone-host status

If the restored keys are for a different address than this server had before, run
`sudo anyone-host setup` once more, so anyone-host records the address.

After a restore (and whenever setup runs with keys that were already there, for example after an
uninstall that kept them), the site can take a few minutes to become reachable: the network may
still hand out the old copy of your site's record. Setup says "Re-using your existing address",
asks anon to fetch the record again while it waits, and waits up to 15 minutes. A brand-new
address is usually reachable within a minute or two.

## Move your site to a new server

1. On the new server, [install anyone-host](install.md) and run `sudo anyone-host setup`.
   Setup creates a new, temporary address. That is expected: setup installs anon, and anon must
   be installed before keys can be restored.
2. Copy your backup to the new server, then restore it with the commands above.
3. Run `sudo anyone-host setup` once more. It reads the restored address and saves it.
4. Publish your files again: `sudo anyone-host publish /srv/anyone-site`.
5. Shut down the old server, so two machines don't answer for the same address.
6. Make a new backup on the new server if you like; the keys are the same, so the old backup still
   works too.

Your short name keeps working: it points to the address, and the address moved with the key.

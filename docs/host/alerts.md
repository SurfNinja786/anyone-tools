# Phone alerts when your site is down

anyone-host can send a message to your phone with **ntfy**, a free notification app (ntfy.sh,
on Android and iPhone). Alerts are **off** until you turn them on, because sending one can
reveal something about your server (see "What the ntfy server learns" below).

## When you get one

The watchdog checks your site every 10 minutes (and 5 minutes after the server starts), through
the Anyone network, like a visitor would. If the site does not answer, it finds out why:

- **The Anyone network itself is unreachable from your server:** that is not your site's fault.
  It writes "network issue" in its log and does nothing else: no restart and no alert. If this
  goes on for 6 checks in a row (about an hour), it stops trusting that explanation and treats it
  like the next case.
- **anon on your server is stuck** (it is not running, or does not accept connections): it
  restarts anon.
- **The network is fine:** it restarts anon and nginx.

Before each restart it checks that program's settings files (`nginx -t`, and anon's own check),
and does not restart a program whose settings are broken: the restart would stop it instead of
fixing it. After a restart it waits 2 minutes and checks again. Only if the site is **still** down does it
send an alert. Two limits keep it calm:

- It restarts at most once every 30 minutes. If restarts do not help, the wait doubles each time,
  up to 4 hours, so a broken site is not restarted over and over.
- You get at most one alert every 6 hours.

## What an alert says

Every alert, the test alert included, is the same message:

> **Server alert**
> Your server needs attention. Log in and check its status.

It never names your site, its address, or the software it runs. That is on purpose: a normal
ntfy server should learn as little as possible.

**When one arrives**, log in to your server and run:

    sudo anyone-host status

Then follow [troubleshooting](troubleshooting.md).

## Turn alerts on

    sudo anyone-host alerts on

Before anything is saved, it shows this warning and asks `Turn alerts on?`:

> ntfy.sh will see this server's IP address, and can see when your site goes down, which could let it link this server to your site. Visitors still cannot see your IP. To avoid this, use a ntfy server with a .anyone address.

### What the ntfy server learns

The Anyone network has no exit relays at the moment, so it cannot carry messages to normal
websites such as ntfy.sh. The alert therefore goes there directly from your server. So ntfy.sh
learns:

- that a server at your IP address sends alerts, and **when**.

It does not learn your site's address or name, or anything about your visitors. But someone who
watches both ntfy.sh and your site could notice that your site went down at the same times your
IP sent an alert, and link the two. That is the "link this server to your site" in the warning.

If that matters to you, keep alerts off, or use your own ntfy server with a `.anyone` address
(below). That is the recommended setup if you want alerts and your server's location matters.

One more detail: the request says it comes from "ntfy" (the same name ntfy's own apps use), but
the program anyone-host is built with (Bun) also adds its own `Accept` and `Accept-Encoding`
headers. A careful observer could tell that it is not the real ntfy app. It still says nothing
about your site.

### Subscribe on your phone

After you agree, it prints an address like `https://ntfy.sh/k3j9x0q2...`. In the ntfy app, tap
**+** and subscribe to that topic (the long random part). Keep it private: anyone who has it can
read your alerts.

Send a test:

    sudo anyone-host alerts test

It shows the same warning again (for a normal ntfy server), then sends one "Server alert".

## Your own ntfy server on the Anyone network

If you run ntfy yourself as a `.anyone` site, alerts travel through the Anyone network, and that
server never learns your IP address:

    sudo anyone-host alerts on --server http://<its 56-character address>.anyone

- Use the full long address. Short names do not work here yet.
- Use `http://`, not `https://`, and no port: the Anyone network already encrypts the connection
  end to end.
- Your phone can only receive these alerts while it is connected to the Anyone network.

A normal ntfy server is also possible (`--server https://ntfy.example.org`). It sees your IP
address, like ntfy.sh, and anyone-host shows the same warning with its name.

## Turn alerts off

    sudo anyone-host alerts off

The topic is kept, so turning them on again with the same server keeps the same subscription.
Changing the server gives a new topic.

## If an alert does not arrive

If the ntfy server cannot be reached, the watchdog tries once more, then logs "ntfy unreachable"
and tries again on its next check. See what it did with:

    journalctl -u anyone-host-watchdog -n 30

# Give your site a short name

Your site's real address is long (`abcd...xyz.anyone`). A name such as `mysite.anyone` can point
to it, so people can remember it.

Names are sold by Unstoppable Domains (UNS) and are paid for and changed with a crypto wallet.
**anyone-host never touches your wallet**: you buy the name and add one record yourself, and
anyone-host only checks the result. That way no program on your server ever holds the keys to
your money.

## Steps

1. Buy a `.anyone` name at Unstoppable Domains (unstoppabledomains.com).
2. On the server, run (with your own name):

       sudo anyone-host name mysite.anyone

   It prints the exact record to add:

       Key:   token.ANYONE.ANYONE.ANYONE.address
       Value: abcd...xyz.anyone   (your site's full address)

   The record says "this name belongs to this address". Anyone's network reads it to find your
   site.

3. In your Unstoppable Domains dashboard, open the domain and find its records. Depending on the
   dashboard version this is called **Records**, **Crypto addresses** or **Manage**. Add the
   record, save, and confirm the transaction in your wallet. It costs a small network fee on Base.
4. Leave `anyone-host name` running. It checks Anyone's signed list of names every 2 minutes, for
   up to 30 minutes. When the name points to your site it prints:

       ✓ mysite.anyone is live

   Press Ctrl+C to stop watching at any time; the name keeps working without it.

The screen names in the dashboard may differ from the ones above. The **key** and **value** are
what matter.

The list of names is fetched through the Anyone network, and anyone-host checks its signatures,
so a fake list is refused and its servers never learn your server's IP address.

## If it takes longer

Anyone's indexer usually needs 5 to 30 minutes. If `name` stops before your name appears, nothing
is wrong. Check later with:

    sudo anyone-host status

The `Name:` line shows one of:

- `mysite.anyone (live)`: it works.
- `mysite.anyone (not on the hosts list yet)`: wait, the indexer has not picked it up yet.
- `mysite.anyone (points to a different address: ...)`: the record value is wrong. Copy the
  value that `anyone-host name` printed and save the record again.
- `mysite.anyone (could not fetch the hosts list: ...)`: this server could not reach the list
  right now. Try again later.

If you give `anyone-host name` your long address instead of a name, it tells you to buy a short
name first.

# Give the status page a .anyone name

This links a short name such as `status.anyone` to the long hidden-service address.

1. Buy the name `status.anyone`, or any free `.anyone` name, at Unstoppable Domains, using your crypto wallet.
2. In your Unstoppable Domains dashboard, open the domain and go to **Records** (on some versions of the dashboard this is called **Crypto addresses** or **Manage**).
3. Add a record:
   - **Key:** `token.ANYONE.ANYONE.ANYONE.address`
   - **Value:** your full hidden-service address from `/var/lib/anon/status/hostname`, for example `abcd...xyz.anyone`
4. Save it and confirm the transaction in your wallet. This costs a small network fee on Base.
5. Wait 5 to 30 minutes for Anyone's indexer to pick up the change.
6. With AnyoneVPN on, open `http://gadmrvl67444hgzrhsnhzknxaimfnzp6az3wq4d2j7hrf7th34elrrad.anyone/tld/anyone` and look for your name in the list.
7. The status page also lists your own site on its next round.

The screen names in your Unstoppable Domains dashboard may differ from the ones above. The **key** and **value** are what matter.

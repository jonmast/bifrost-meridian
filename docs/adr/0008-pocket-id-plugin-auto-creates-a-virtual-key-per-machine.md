# The pocket-id Plugin auto-creates a Virtual Key per machine

ADR 0007 maps a Pocket ID token's `(sub, client_id)` to a Virtual Key named in site values, so every machine a user runs one client on shares one key, and the Gateway can't tell them apart. Pasted keys were already split per machine (`Opencode Diogenes`, `Opencode Erasmus`), and the sign-in shouldn't lose that. So the Client Plugins name their machine in an `x-bifrost-machine` header (the hostname, or their `machine` option), and for the clients listed under `auto_create` the Plugin resolves the key named `<username> <client name> <machine>`, creating it from a template key on first use. The username comes from Pocket ID's userinfo endpoint, asked once per user with the token being checked, since the access token carries only `sub`. A mapping in site values still wins, so ADR 0007's setup keeps working unchanged.

## Considered Options

- **One Pocket ID client per machine and client** (map `(sub, client_id)` per machine with today's Plugin): rejected. It needs no code, but each machine needs its own Pocket ID client, a config edit on the machine, a Virtual Key, a mapping and a redeploy, which is too much setup for every new machine.
- **Per-machine mappings without auto-creation** (map `(sub, client_id, machine)` to keys made in the dashboard): rejected. It keeps the Plugin read-only, but a new machine still needs a key, a mapping and a redeploy.
- **Name the key after the `sub`**: rejected. It needs no userinfo call, but a key named by a UUID is unreadable in the dashboard and logs.

## Consequences

- A new machine needs no setup: its first request creates its key. Onboarding a user to an auto-created client is adding them to the Pocket ID group.
- The machine name is the client's word, not proven. That is enough for attribution, since a user can only reach keys named after their own username, but it lets a client create keys freely, so `max_machines` caps the keys per user and client (20 by default) and the name must be a DNS label.
- The Plugin now writes through the management API with the setup token, which ADR 0007 used only to read.
- A new key copies the template's provider and model access, provider keys, team and customer, but not budgets, rate limits, MCP or agent grants, so limits belong on a team the template is in.
- Keys live only in the Gateway's database, not in site values. Deleting one makes the next request recreate it; deactivating one blocks that machine.
- Renaming a user in Pocket ID gives their machines new keys after the Gateway restarts, since the Plugin caches usernames for its lifetime. The old keys stay and count towards the limit until deleted.
- A Pocket ID outage now also fails a user's first request after a restart (503), not only token checks with uncached signing keys.

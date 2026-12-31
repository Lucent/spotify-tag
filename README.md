# tagify.me

Use Spotify playlists as tags. Put songs on playlists named `tag:indie`, `tag:electronic` and so on, and [tagify.me](https://tagify.me) keeps two more playlists for you:

- `tag:untagged`: songs in your library that aren't on any tag playlist
- `tag:unsaved`: songs on a tag playlist that aren't in your library

It also lists songs that are on more than one tag playlist. Your own playlists are never changed.

## Running

Create an app in the [Spotify dashboard](https://developer.spotify.com/dashboard) with `APP_URL/callback` as its redirect address.

```sh
cp .env.example .env    # Spotify app keys, address, Cloudflare tunnel token
docker compose up -d
```

It is one Node file with no dependencies. The visitor's Spotify login is kept in their own cookie; the server stores nothing.

Spotify's Personal tier allows the app's owner, who needs Premium, and up to five other people added in the dashboard.

## Tests

```sh
node --test test/run.test.mjs
```

They run the real server against a stand-in for Spotify's API.

## License

AGPL-3.0. See [LICENSE](LICENSE).

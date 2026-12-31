/* Loaded with node --import: answers the app's Spotify calls from memory.
   Anything Spotify removed in February 2026 gets a 404, as it would live. */
const track = n => ({ uri: `spotify:track:${n}`, name: `Song ${n}`, artists: [{ name: "Artist" }], external_urls: { spotify: `https://open.spotify.com/track/${n}` } });
const range = (a, b) => Array.from({ length: b - a }, (_, i) => a + i);

const saved = range(0, 260);                     // 0-259 liked
const lists = {
	dance: { name: "tag:dance", uris: [0, 1, 900] },          // 900 isn't liked
	indie: { name: "Tag:Indie", uris: [1, 2] },               // 1 is on both
	unsaved: { name: "tag:unsaved", uris: [900, 901, 5] },    // left from an earlier run
	other: { name: "Road trip", uris: [7] },
};
for (const l of Object.values(lists)) l.uris = l.uris.map(n => `spotify:track:${n}`);

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const page = (all, q) => json({ total: all.length, items: all.slice(+q.get("offset"), +q.get("offset") + +q.get("limit")) });

globalThis.fetch = async (input, { method = "GET", body } = {}) => {
	const url = new URL(input), path = url.pathname.replace("/v1", "");
	if (url.host === "accounts.spotify.com") return json({ access_token: "a", refresh_token: "r", expires_in: 3600 });
	const send = body && JSON.parse(body);
	let m;
	if (method === "GET" && path === "/me/tracks") return page(saved.map(n => ({ track: track(n) })), url.searchParams);
	if (method === "GET" && path === "/me/playlists") return page(Object.entries(lists).map(([id, l]) => ({ id, name: l.name })), url.searchParams);
	if (method === "GET" && (m = path.match(/^\/tracks\/(\d+)$/))) return json(track(m[1]));
	if (method === "POST" && path === "/me/playlists") { lists.made = { name: send.name, uris: [] }; return json({ id: "made" }, 201); }
	if (m = path.match(/^\/playlists\/(\w+)\/items$/)) {
		const l = lists[m[1]];
		if (method === "GET") return page([...l.uris.map(uri => ({ item: { uri } })), { item: null }], url.searchParams);
		if (send.uris.length > 100) return json({ error: "too many" }, 400);
		l.uris = method === "PUT" ? send.uris : [...l.uris, ...send.uris];
		console.log("LISTS " + JSON.stringify(Object.fromEntries(Object.values(lists).map(l => [l.name, l.uris.map(u => +u.split(":")[2])]))));
		return json({ snapshot_id: "s" }, method === "PUT" ? 200 : 201);
	}
	return json({ error: `${method} ${path}` }, 404);
};

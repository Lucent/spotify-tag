import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, normalize } from "node:path";

const PREFIX = "tag:";
const UNTAGGED = "untagged";
const UNSAVED = "unsaved";

const PORT = process.env.PORT;
const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, APP_URL } = process.env;
const REDIRECT_URI = `${APP_URL}/callback`;
const SCOPES = "user-library-read playlist-read-private playlist-modify-public playlist-modify-private";

const authorizeUrl = state => "https://accounts.spotify.com/authorize?" + new URLSearchParams({
	client_id: SPOTIFY_CLIENT_ID,
	response_type: "code",
	redirect_uri: REDIRECT_URI,
	scope: SCOPES,
	state,
});

const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function tokenRequest(params) {
	const res = await fetch("https://accounts.spotify.com/api/token", {
		method: "POST",
		headers: {
			Authorization: "Basic " + Buffer.from(`${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`).toString("base64"),
			"Content-Type": "application/x-www-form-urlencoded",
		},
		body: new URLSearchParams(params),
	});
	if (!res.ok) throw new Error(`Token request failed: ${res.status}`);
	return res.json();
}

const readCookie = (req, name) => req.headers.cookie?.split("; ").find(c => c.startsWith(name + "="))?.slice(name.length + 1);

const cookie = (name, value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;

// Session is the token set itself, stored client-side in an HttpOnly cookie
function readSession(req) {
	const value = readCookie(req, "tagify");
	if (!value) return null;
	try { return JSON.parse(Buffer.from(value, "base64url").toString()); } catch { return null; }
}

function sessionCookie(session) {
	return session ? cookie("tagify", Buffer.from(JSON.stringify(session)).toString("base64url"), 30 * 86400) : cookie("tagify", "", 0);
}

class Spotify {
	constructor(session) {
		this.session = session;
	}

	async ensureFresh() {
		if (Date.now() > this.session.expires_at - 60_000) await this.refresh();
	}

	async refresh() {
		const data = await tokenRequest({ grant_type: "refresh_token", refresh_token: this.session.refresh_token });
		this.session.access_token = data.access_token;
		if (data.refresh_token) this.session.refresh_token = data.refresh_token;
		this.session.expires_at = Date.now() + data.expires_in * 1000;
	}

	async request(method, endpoint, body) {
		for (let attempt = 0; ; attempt++) {
			const res = await fetch("https://api.spotify.com/v1" + endpoint, {
				method,
				headers: {
					Authorization: `Bearer ${this.session.access_token}`,
					...body && { "Content-Type": "application/json" },
				},
				body: body && JSON.stringify(body),
			});
			if (res.status === 401 && attempt === 0) {
				await this.refresh();
				continue;
			}
			if (res.status === 429 && attempt < 5) {
				if ((await res.clone().text()).includes("QUOTA_EXCEEDED")) throw new Error("Spotify's usage limit for this site is reached. Try again later.");
				await new Promise(r => setTimeout(r, 1000 * (Number(res.headers.get("retry-after")) || 1)));
				continue;
			}
			if (!res.ok) throw new Error(`Spotify ${method} ${endpoint}: ${res.status} ${await res.text()}`);
			return res.status === 204 ? null : res.json().catch(() => null);
		}
	}

	// onPage is told how much has been read, 0 to 1
	async *paginate(endpoint, onPage = () => {}) {
		const sep = endpoint.includes("?") ? "&" : "?";
		for (let offset = 0, total = 1; offset < total; offset += 50) {
			const page = await this.request("GET", `${endpoint}${sep}offset=${offset}&limit=50`);
			total = page.total;
			yield* page.items;
			onPage(Math.min(1, (offset + 50) / total));
		}
	}

	async createPlaylist(name, description) {
		return this.request("POST", "/me/playlists", { name, description });
	}
}

const describe = track => ({
	artists: track.artists.map(a => a.name).join(", "),
	title: track.name,
	url: track.external_urls.spotify,
});

async function getSavedTracks(api, onPage) {
	const library = new Map();
	for await (const { track } of api.paginate("/me/tracks", onPage))
		library.set(track.uri, describe(track));
	return library;
}

// Playlists whose name starts with tag: (case-insensitive), as name -> id
async function getPlaylists(api) {
	const playlists = new Map();
	for await (const item of api.paginate("/me/playlists")) {
		if (item.name.toLowerCase().startsWith(PREFIX))
			playlists.set(item.name, item.id);
	}
	return playlists;
}

// uri -> the track, and the playlist ids it is on
async function getPlaylistTracks(api, playlistId, tagged) {
	for await (const { item } of api.paginate(`/playlists/${playlistId}/items`)) {
		if (!item) continue;          // no longer on Spotify
		if (!tagged.has(item.uri)) tagged.set(item.uri, { ...describe(item), on: [] });
		tagged.get(item.uri).on.push(playlistId);
	}
}

async function populatePlaylist(api, uris, playlistId) {
	// PUT replaces the contents in one step; Spotify takes 100 tracks a request
	await api.request("PUT", `/playlists/${playlistId}/items`, { uris: uris.slice(0, 100) });
	for (let i = 100; i < uris.length; i += 100)
		await api.request("POST", `/playlists/${playlistId}/items`, { uris: uris.slice(i, i + 100) });
	return uris.length;
}

async function runTagger(api, out) {
	const plain = t => `${esc(t.artists)} - ${esc(t.title)}`;
	const artistTitle = t => `<a href='${esc(t.url)}'>${plain(t)}</a>`;
	const lookupPlaylists = (ids, all) =>
		ids.map(id => `<code>${esc([...all.entries()].find(([, v]) => v === id)?.[0] ?? id)}</code>`).join(", ");

	out.write("<p>Reading your library.</p>");
	const library = await getSavedTracks(api, out.progress);
	if (library.size === 0) {
		out.write(`<p class='Error'>You have not saved any tracks to your library. This tool creates a list of tracks in your liked playlist which are not on any <code>${PREFIX}</code> playlists.</p>\n`);
		return;
	}
	out.write(`<p>Library contains ${library.size} saved tracks.</p>\n`);

	const playlists = await getPlaylists(api);
	// The two this tool fills are results, not tags
	const generated = {};
	for (const [name, id] of playlists)
		if ([PREFIX + UNTAGGED, PREFIX + UNSAVED].includes(name.toLowerCase())) {
			generated[name.toLowerCase()] = id;
			playlists.delete(name);
		}
	if (playlists.size === 0) {
		out.write(`<p class='Error'>Tag tracks by placing them in playlists starting with <code>${PREFIX}</code> like <code>${PREFIX}dance</code> then run this tool again.</p>\n`);
		return;
	}
	out.write(`<p>${playlists.size} of your playlists are prefixed with <code>${PREFIX}</code> and will be treated as tags.</p>\n`);
	out.write("<ul>\n" + [...playlists.keys()].map(name => `<li><code>${esc(name)}</code></li>\n`).join("") + "</ul>\n");

	const tagged = new Map();
	let read = 0;
	for (const id of playlists.values()) {
		await getPlaylistTracks(api, id, tagged);
		out.progress(++read / playlists.size);
	}
	if (tagged.size === 0) {
		out.write(`<p class='Error'>You created <code>${PREFIX}</code> playlists, but they did not contain any tracks. Add tracks to those playlists and run this tool again.</p>\n`);
		return;
	}
	out.write(`<p>Found ${tagged.size} tracks in ${playlists.size} <code>${PREFIX}</code> playlists.</p>\n`);

	// Tracks tagged but not saved, and tracks on multiple tag playlists
	const notInLibrary = [];
	const notInLibraryPretty = [];
	const multiple = [];
	for (const [uri, { on: onPlaylists, ...track }] of tagged) {
		if (!library.has(uri)) {
			if (!uri.startsWith("spotify:local:")) notInLibrary.push(uri);
			notInLibraryPretty.push(`<li>${plain(track)} is on ${lookupPlaylists(onPlaylists, playlists)}</li>\n`);
		}
		if (onPlaylists.length > 1) {
			const label = library.has(uri) ? artistTitle(library.get(uri)) : plain(track);
			multiple.push(`<li>${label} in ${lookupPlaylists(onPlaylists, playlists)}</li>\n`);
		}
	}
	out.write("<h3>Tracks in multiple playlists</h3>\n<ul>\n" + multiple.join("") + "</ul>\n");

	const unsavedId = generated[PREFIX + UNSAVED]
		?? (await api.createPlaylist(PREFIX + UNSAVED, "Generated automatically by tagify.me from all unsaved tracks on playlists.")).id;
	const unsavedCount = await populatePlaylist(api, notInLibrary, unsavedId);
	out.write(`<p>Placed ${unsavedCount} unsaved but tagged tracks in the <code>${PREFIX + UNSAVED}</code> playlist.</p>\n`);
	out.write("<ul>\n" + notInLibraryPretty.join("") + "</ul>\n");

	let untaggedId = generated[PREFIX + UNTAGGED];
	if (!untaggedId) {
		out.write(`<p>Couldn't find a playlist with the name <code>${PREFIX + UNTAGGED}</code> so it is being created.</p>\n`);
		untaggedId = (await api.createPlaylist(PREFIX + UNTAGGED, "Generated automatically by tagify.me from all liked tracks minus tracks on tag: playlists.")).id;
	}

	const untagged = [...library.keys()].filter(uri => !tagged.has(uri));
	const untaggedCount = await populatePlaylist(api, untagged, untaggedId);
	out.write(`<p>Placed ${untaggedCount} untagged tracks in the <code>${PREFIX + UNTAGGED}</code> playlist.</p>\n`);
}

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8" };

async function serveStatic(res, urlPath) {
	const rel = normalize(urlPath).replace(/^(\.\.[/\\])+/, "");
	const file = join("public", rel === "/" || rel === "." ? "index.html" : rel);
	try {
		const body = await readFile(file);
		const type = MIME[file.slice(file.lastIndexOf("."))];
		if (!type) throw new Error("unsupported type");
		res.writeHead(200, { "Content-Type": type });
		res.end(body);
	} catch {
		res.writeHead(404, { "Content-Type": "text/plain" });
		res.end("Not found");
	}
}

const redirect = (res, location, headers = {}) => {
	res.writeHead(302, { Location: location, ...headers });
	res.end();
};

// Send the visitor to Spotify with a one-time value that must come back with them
const login = (res, ...cookies) => {
	const state = randomUUID();
	redirect(res, authorizeUrl(state), { "Set-Cookie": [cookie("tagify_state", state, 600), ...cookies] });
};

createServer(async (req, res) => {
	const url = new URL(req.url, APP_URL);
	// Path only: the query of /callback carries Spotify's login code
	res.on("finish", () => console.log(`${req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress} ${req.method} ${url.pathname} ${res.statusCode}`));
	try {
		switch (url.pathname) {
			case "/callback": {
				const code = url.searchParams.get("code");
				const state = readCookie(req, "tagify_state");
				if (!code || !state || state !== url.searchParams.get("state")) return redirect(res, "/");
				const data = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI });
				const session = {
					access_token: data.access_token,
					refresh_token: data.refresh_token,
					expires_at: Date.now() + data.expires_in * 1000,
				};
				return redirect(res, "/run", { "Set-Cookie": [sessionCookie(session), cookie("tagify_state", "", 0)] });
			}
			case "/logout":
				return redirect(res, "/", { "Set-Cookie": sessionCookie(null) });
			case "/":
			case "/index.html": {
				let body = await readFile("public/index.html", "utf8");
				if (!readSession(req)) body = body.replace(/^.*href="\/logout".*\n/m, "");
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				return res.end(body);
			}
			case "/run": {
				const session = readSession(req);
				if (!session) return login(res);
				const api = new Spotify(session);
				try {
					await api.ensureFresh();
				} catch {
					return login(res, sessionCookie(null));
				}
				res.writeHead(200, {
					"Content-Type": "text/html; charset=utf-8",
					"Cache-Control": "no-cache",
					"Set-Cookie": sessionCookie(api.session),
				});
				return res.end(`<!DOCTYPE html>
<html lang="en">
 <head>
  <title>Use Playlists as Tags on Spotify</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="subpage.css">
  <link href="https://fonts.googleapis.com/css?family=Nunito:700,900" rel="stylesheet">
  <script defer data-domain="tagify.me" src="https://plausible.io/js/script.js"></script>
 </head>
 <body>
  <h1>tagify.me</h1>
  <h2>Use Playlists as Tags on Spotify</h2>
  <main></main>
  <p><progress></progress></p>
  <script type="module">
   const main = document.querySelector("main"), bar = document.querySelector("progress");
   const events = new EventSource("/events");
   const stop = html => { events.close(); bar.parentElement.remove(); main.insertAdjacentHTML("beforeend", html); };
   events.onmessage = e => main.insertAdjacentHTML("beforeend", e.data);
   events.addEventListener("progress", e => bar.value = e.data);
   events.addEventListener("done", () => stop("<p>Finished. <a href='/'>Back to the start</a></p>"));
   // the browser would reconnect, which would start the whole run again
   events.onerror = () => stop("<p class='Error'>The connection was lost. Reload the page to start again.</p>");
  </script>
 </body>
</html>
`);
			}
			// The run itself, as server-sent events: Cloudflare's tunnel holds an ordinary page back until it is complete
			case "/events": {
				const session = readSession(req);
				if (!session) {
					res.writeHead(401);
					return res.end();
				}
				res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
				const send = (event, data) => res.write(`event: ${event}\n${data.split("\n").map(line => `data: ${line}\n`).join("")}\n`);
				const out = { write: html => send("message", html), progress: part => send("progress", part.toFixed(3)) };
				try {
					await runTagger(new Spotify(session), out);
				} catch (e) {
					console.error(e);
					out.write(`<p class='Error'>Something went wrong talking to Spotify: ${esc(e.message)}</p>`);
				}
				send("done", "");
				return res.end();
			}
			default:
				return serveStatic(res, url.pathname);
		}
	} catch (e) {
		console.error(e);
		res.writeHead(500, { "Content-Type": "text/plain" });
		res.end("Internal server error");
	}
}).listen(PORT, () => console.log(`tagify listening on :${PORT}`));

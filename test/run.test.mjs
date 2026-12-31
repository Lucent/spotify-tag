import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

const PORT = 18080, base = `http://localhost:${PORT}`;
let app, log = "";
const get = (path, cookie = "") => fetch(base + path, { redirect: "manual", headers: { cookie } });
const jar = res => res.headers.getSetCookie().map(c => c.split(";")[0]);

before(async () => {
	app = spawn(process.execPath, ["--import", "./test/fake-spotify.mjs", "server/app.mjs"], { env: { PORT, APP_URL: base, SPOTIFY_CLIENT_ID: "id", SPOTIFY_CLIENT_SECRET: "secret" } });
	app.stdout.on("data", d => log += d);
	app.stderr.on("data", d => log += d);
	await once(app.stdout, "data");
});
after(() => app.kill());

test("login, then a full run", async () => {
	const start = await get("/run");
	const state = new URL(start.headers.get("location")).searchParams.get("state");
	const back = await get(`/callback?code=SECRETCODE&state=${state}`, jar(start).join("; "));
	assert.equal(back.headers.get("location"), "/run");

	assert.match(await (await get("/run", jar(back)[0])).text(), /EventSource\("\/events"\)/);
	const events = await get("/events", jar(back)[0]);
	assert.match(events.headers.get("content-type"), /event-stream/);
	const page = await events.text();
	assert.deepEqual([...page.matchAll(/event: progress\ndata: (.*)/g)].map(m => +m[1]), [0.192, 0.385, 0.577, 0.769, 0.962, 1, 0.5, 1]);
	assert.match(page, /event: done\ndata: \n\n$/);
	assert.match(page, /Artist - Song 900 is on/);
	assert.doesNotMatch(page, /went wrong/);
	assert.match(page, /Library contains 260 saved tracks/);
	assert.match(page, /2 of your playlists/);
	assert.match(page, /Song 1<\/a> in <code>tag:dance<\/code>, <code>Tag:Indie<\/code>/);
	assert.doesNotMatch(page, /Song 900.* in <code>/);          // on one tag and tag:unsaved is not two tags

	const lists = JSON.parse(log.match(/LISTS .*/g).at(-1).slice(6));
	assert.deepEqual(lists["tag:unsaved"], [900]);              // 901 has no tag any more
	assert.deepEqual(lists["tag:untagged"], [...Array(260).keys()].filter(n => n > 2));
	assert.deepEqual(lists["Road trip"], [7]);
	assert.doesNotMatch(log, /SECRETCODE/);
});

test("a login that didn't start here is refused", async () => {
	for (const [path, cookie] of [["/callback?code=x", ""], ["/callback?code=x&state=b", "tagify_state=a"], ["/callback?error=access_denied&state=a", "tagify_state=a"]]) {
		const res = await get(path, cookie);
		assert.equal(res.headers.get("location"), "/");
		assert.deepEqual(res.headers.getSetCookie(), []);
	}
});

test("pages and files", async () => {
	assert.doesNotMatch(await (await get("/")).text(), /Log out/);
	assert.match(await (await get("/", `tagify=${Buffer.from("{}").toString("base64url")}`)).text(), /Log out/);
	assert.equal((await get("/subpage.css")).status, 200);
	assert.equal((await get("/events")).status, 401);
	assert.equal((await get("/..%2f..%2fserver/app.mjs")).status, 404);
});

/**
 * Offline tests, part 2: background work, files, downloads and the API key.
 * No network, no API key, no cost. Run `npm run build` first (npm test does).
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { CLIP, TEST_KEY, box, inlineClip, interaction, savedPath, startRig } from "./helpers/fake-google.js";

let rig;

beforeEach(async () => {
    rig = await startRig();
});
afterEach(async () => {
    await rig.stop();
});

/** Restart the server with another environment. */
async function restart(env) {
    await rig.stop();
    rig = await startRig(env);
}

describe("background, status, history and cleanup", () => {
    it("returns at once, then saves the clip when the status shows it is done", async () => {
        rig.fake.create = () => ({ json: interaction("v1_bg", "in_progress") });
        rig.fake.get = (id) => ({ json: interaction(id, "in_progress") });
        const started = await rig.call("video_generate", {
            prompt: "a kite",
            duration: 4,
            resolution: "1080p",
            background: true,
        });
        assert.equal(rig.fake.creates()[0].body.background, true);
        assert.match(started.text, /Operation ID: v1_bg/);
        assert.match(started.text, /Estimated price: \$0\.42/);
        assert.match((await rig.call("video_status", { operationId: "v1_bg" })).text, /in progress/i);

        rig.fake.get = (id) => ({ json: interaction(id, "completed", inlineClip) });
        const done = await rig.call("video_status", { operationId: "v1_bg" });
        assert.ok(!done.isError, done.text);
        assert.deepEqual(fs.readFileSync(savedPath(done.text)), CLIP);
        assert.match(done.text, /Length: 4 s/);
        assert.match(done.text, /Resolution: 1080p/);

        const again = await rig.call("video_status", { operationId: "v1_bg" });
        assert.equal(savedPath(again.text), savedPath(done.text));
        assert.equal(fs.readdirSync(rig.outputDir).length, 1);
    });

    it("waits for the clip when not in background", async () => {
        rig.fake.create = () => ({ json: interaction("v1_w", "in_progress") });
        const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(!isError, text);
        assert.ok(fs.existsSync(savedPath(text)));
    });

    it("names the operation and the cost when polling fails", async () => {
        rig.fake.create = () => ({ json: interaction("v1_p", "in_progress") });
        rig.fake.get = () => ({ status: 403, json: [{ error: { message: "denied for now" } }] });
        const waiting = await rig.call("video_generate", { prompt: "a kite" });
        const checked = await rig.call("video_status", { operationId: "v1_p" });
        for (const { text, isError } of [waiting, checked]) {
            assert.ok(isError);
            assert.match(text, /denied for now/);
            assert.match(text, /may still finish and cost money/);
            assert.match(text, /operation ID v1_p/);
        }
        rig.fake.get = (id) => ({ json: interaction(id, "completed", inlineClip) });
        assert.ok(!(await rig.call("video_status", { operationId: "v1_p" })).isError);
    });

    it("keeps a job whose status it does not know, and drops one that has ended", async () => {
        const check = () => rig.call("video_status", { operationId: "v1_s" });
        rig.fake.create = () => ({ json: interaction("v1_s", "in_progress") });
        await rig.call("video_generate", { prompt: "a kite", background: true });
        for (const status of ["requires_action", "some_new_status"]) {
            rig.fake.get = (id) => ({ json: interaction(id, status) });
            const { text, isError } = await check();
            assert.ok(isError);
            assert.ok(text.includes(status), text);
            assert.match(text, /may still finish and cost money/);
            assert.match(text, /operation ID v1_s/);
        }
        rig.fake.get = (id) => ({ json: interaction(id, "cancelled") });
        assert.match((await check()).text, /cancelled/);
        assert.match((await check()).text, /Unknown operation/);
    });

    it("names the operation when the output folder cannot be used", async () => {
        fs.mkdirSync(path.dirname(rig.outputDir), { recursive: true });
        fs.writeFileSync(rig.outputDir, "a file where the folder should be");
        const failed = await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(failed.isError);
        assert.match(failed.text, /could not be saved/);
        assert.match(failed.text, /operation ID v1_1/);

        fs.rmSync(rig.outputDir);
        const { text, isError } = await rig.call("video_status", { operationId: "v1_1" });
        assert.ok(!isError, text);
    });

    it("says that the file is gone when it was deleted after the generation", async () => {
        const file = savedPath((await rig.call("video_generate", { prompt: "a kite" })).text);
        fs.rmSync(file);
        const { text, isError } = await rig.call("video_status", { operationId: "v1_1" });
        assert.ok(isError);
        assert.match(text, /file is gone/);
        assert.ok(text.includes(file));
    });

    it("says so when the operation is unknown", async () => {
        const { text, isError } = await rig.call("video_status", { operationId: "v1_none" });
        assert.ok(isError);
        assert.match(text, /Unknown operation/);
    });

    it("lists a running generation, so that a caller who stopped waiting finds it", async () => {
        rig.fake.create = () => ({ json: interaction("v1_run", "in_progress") });
        rig.fake.get = (id) => ({ json: interaction(id, "in_progress") });
        const caller = new AbortController();
        const waiting = rig.client.callTool(
            { name: "video_generate", arguments: { prompt: "a kite" } },
            undefined,
            { signal: caller.signal }
        );
        waiting.catch(() => {});
        const end = Date.now() + 4000;
        let text = "";
        while (!text.includes("v1_run") && Date.now() < end) {
            text = (await rig.call("video_history")).text;
        }
        caller.abort();
        await assert.rejects(waiting);
        text = (await rig.call("video_history")).text;
        assert.match(text, /not saved yet/i);
        assert.match(text, /Operation ID: v1_run/);
        assert.match(text, /Prompt: a kite/);
        assert.doesNotMatch(text, /No videos/);

        rig.fake.get = (id) => ({ json: interaction(id, "completed", inlineClip) });
        await rig.call("video_status", { operationId: "v1_run" });
        assert.doesNotMatch((await rig.call("video_history")).text, /not saved yet/i);
    });

    it("keeps the warning and the operation when Google's error is broken JSON", async () => {
        const broken = { status: 500, bytes: Buffer.from('{"error": {"message": "bad \\q"}}') };
        rig.fake.create = () => broken;
        const refused = await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(refused.isError);
        assert.match(refused.text, /may have started and may cost money/);

        rig.fake.create = () => ({ json: interaction("v1_j", "in_progress") });
        rig.fake.get = () => broken;
        await rig.call("video_generate", { prompt: "a kite", background: true });
        const { text, isError } = await rig.call("video_status", { operationId: "v1_j" });
        assert.ok(isError);
        assert.match(text, /operation ID v1_j/);
    });

    it("sends nothing to the target of a redirect on create or status", async () => {
        const seen = [];
        const other = http.createServer((req, res) => {
            seen.push(req.url);
            res.end("{}");
        });
        await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
        try {
            const location = `http://127.0.0.1:${other.address().port}/elsewhere`;
            for (const status of [302, 307]) {
                rig.fake.create = () => ({ status, location });
                const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
                assert.ok(isError);
                assert.match(text, /may have started and may cost money/);

                rig.fake.create = () => ({ json: interaction("v1_r", "in_progress") });
                rig.fake.get = () => ({ status, location });
                await rig.call("video_generate", { prompt: "a kite", background: true });
                const checked = await rig.call("video_status", { operationId: "v1_r" });
                assert.ok(checked.isError);
                assert.match(checked.text, /operation ID v1_r/);
            }
            assert.deepEqual(seen, []);
        } finally {
            other.closeAllConnections();
            await new Promise((resolve) => other.close(resolve));
        }
    });

    it("lists the clips and deletes them", async () => {
        assert.match((await rig.call("video_history")).text, /No videos/);
        const first = savedPath((await rig.call("video_generate", { prompt: "a kite" })).text);
        const second = savedPath((await rig.call("video_generate", { prompt: "a boat" })).text);
        const history = (await rig.call("video_history")).text;
        assert.ok(history.indexOf(second) < history.indexOf(first), "newest first");
        assert.match(history, /Length: 8 s/);

        const videoId = path.basename(first, ".mp4");
        assert.match((await rig.call("video_cleanup", { videoId })).text, /Deleted: 1/);
        assert.ok(!fs.existsSync(first) && fs.existsSync(second));
        assert.match((await rig.call("video_cleanup", { all: true })).text, /Deleted: 1/);
        assert.ok(!fs.existsSync(second));
    });

    it("says that the video was deleted when its status is asked after a cleanup", async () => {
        await rig.call("video_generate", { prompt: "a kite" });
        await rig.call("video_cleanup", { all: true });
        const { text, isError } = await rig.call("video_status", { operationId: "v1_1" });
        assert.ok(isError);
        assert.match(text, /was deleted with video_cleanup/);
        assert.equal(rig.fake.requests.length, 1, "it asks Google nothing");
    });
});

describe("download by address", () => {
    const uri = "https://elsewhere.example/v1beta/files/abc-123:download?alt=media";

    it("downloads from the API host only, whatever host the answer names", async () => {
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        const { text, isError } = await rig.call("video_generate", { prompt: "a kite", resolution: "4k" });
        assert.ok(!isError, text);
        assert.deepEqual(fs.readFileSync(savedPath(text)), CLIP);
        const download = rig.fake.requests.at(-1);
        assert.match(download.url, /\/files\/abc-123:download\?alt=media$/);
    });

    it("follows a redirect, but gives the key only to the API host", async () => {
        const seen = [];
        const storage = http.createServer((req, res) => {
            seen.push(req.headers);
            res.end(CLIP);
        });
        await new Promise((resolve) => storage.listen(0, "127.0.0.1", resolve));
        rig.fake.create = () => ({ json: interaction("v1_r", "completed", { uri }) });
        rig.fake.download = (name) =>
            name === "abc-123:download"
                ? { status: 302, location: "/v1beta/files/moved:download" }
                : { status: 302, location: `http://127.0.0.1:${storage.address().port}/clip` };
        const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
        storage.closeAllConnections();
        await new Promise((resolve) => storage.close(resolve));

        assert.ok(!isError, text);
        assert.deepEqual(fs.readFileSync(savedPath(text)), CLIP);
        assert.equal(rig.fake.requests.at(-1).headers["x-goog-api-key"], TEST_KEY);
        assert.equal(seen.length, 1);
        assert.ok(!JSON.stringify(seen).includes(TEST_KEY));
    });

    it("refuses an answer that is empty or no MP4", async () => {
        for (const video of [{ uri }, { data: Buffer.from("<html>sorry</html>").toString("base64") }]) {
            for (const bytes of [Buffer.alloc(0), Buffer.from("<html>sorry</html>")]) {
                rig.fake.create = () => ({ json: interaction("v1_n", "completed", video) });
                rig.fake.download = () => ({ bytes });
                const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
                assert.ok(isError, text);
                assert.match(text, /not an MP4 video/);
                assert.match(text, /v1_n/);
            }
        }
        assert.deepEqual(fs.readdirSync(rig.outputDir), []);
    });

    it("refuses a cut-off MP4 and keeps the paid clip reachable", async () => {
        const noPicture = Buffer.concat([box("ftyp", "isom"), box("moov", "index")]);
        for (const bytes of [CLIP.subarray(0, 14), CLIP.subarray(0, -1), noPicture]) {
            rig.fake.create = () => ({ json: interaction("v1_c", "completed", { uri }) });
            rig.fake.download = () => ({ bytes });
            const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
            assert.ok(isError, text);
            assert.match(text, /MP4 video is cut off/);
            assert.match(text, /video_status with operation ID v1_c/);
            assert.deepEqual(fs.readdirSync(rig.outputDir), []);
        }
    });

    it("accepts an MP4 with a 64-bit box size, or a last box that runs to the end", async () => {
        const long = box("mdat", "\0\0\0\0\0\0\0\x15video");
        long.writeUInt32BE(1);
        const open = box("mdat", "video");
        open.writeUInt32BE(0);
        for (const last of [long, open]) {
            const bytes = Buffer.concat([box("ftyp", "isom"), box("moov", "index"), last]);
            rig.fake.create = () => ({ json: interaction("v1_b", "completed", { uri }) });
            rig.fake.download = () => ({ bytes });
            const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
            assert.ok(!isError, text);
            assert.deepEqual(fs.readFileSync(savedPath(text)), bytes);
        }
    });

    it("keeps the paid clip reachable when the download fails or breaks off", async () => {
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        rig.fake.get = (id) => ({ json: interaction(id, "completed", { uri }) });
        for (const broken of [
            { status: 403, json: { error: { message: "denied" } } },
            { bytes: CLIP, cut: true },
        ]) {
            rig.fake.download = () => broken;
            const failed = await rig.call("video_generate", { prompt: "a kite" });
            assert.ok(failed.isError);
            assert.match(failed.text, /v1_u/);
            assert.deepEqual(fs.readdirSync(rig.outputDir), []);
        }

        rig.fake.download = () => ({ bytes: CLIP });
        const { text, isError } = await rig.call("video_status", { operationId: "v1_u" });
        assert.ok(!isError, text);
        assert.deepEqual(fs.readFileSync(savedPath(text)), CLIP);
    });
});

describe("API key", () => {
    it("works under either name", async () => {
        for (const name of ["GOOGLE_API_KEY", "GEMINI_API_KEY"]) {
            await restart({ [name]: TEST_KEY });
            const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
            assert.ok(!isError, text);
            assert.equal(rig.fake.requests[0].headers["x-goog-api-key"], TEST_KEY);
        }
    });

    it("names both variables when no key is set", async () => {
        await restart({});
        const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(isError);
        assert.match(text, /GOOGLE_API_KEY/);
        assert.match(text, /GEMINI_API_KEY/);
    });

    it("never puts the key in an address, an error or the log", async () => {
        const uri = "https://elsewhere.example/v1beta/files/abc:download?alt=media";
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(rig.fake.requests.every((r) => !r.url.includes(TEST_KEY)));

        const leak = `bad call https://x.example/?key=${TEST_KEY}`;
        const answers = [];
        rig.fake.create = () => ({ status: 400, json: { error: { message: leak } } });
        answers.push(await rig.call("video_generate", { prompt: "a kite" }));
        rig.fake.create = () => ({ json: interaction("v1_f", "failed", undefined, { errors: [{ message: leak }] }) });
        answers.push(await rig.call("video_generate", { prompt: "a kite" }));
        rig.fake.create = () => ({ json: interaction("v1_d", "completed", { uri }) });
        rig.fake.download = () => ({ status: 403, json: { error: { message: leak } } });
        answers.push(await rig.call("video_generate", { prompt: "a kite" }));
        for (const { text, isError } of answers) {
            assert.ok(isError);
            assert.match(text, /bad call|could not be saved/);
            assert.ok(!text.includes(TEST_KEY), text);
        }
        assert.ok(!rig.stderr().includes(TEST_KEY));
    });

    it("does not show a malformed key, which the HTTP client quotes in its error", async () => {
        await restart({ GOOGLE_API_KEY: "first-half\nsecond-half" });
        const { text, isError } = await rig.call("video_generate", { prompt: "a kite" });
        assert.ok(isError);
        assert.doesNotMatch(text + rig.stderr(), /first-half|second-half/);
    });
});

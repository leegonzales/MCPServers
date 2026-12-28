/**
 * Offline tests, part 2: background work, files, downloads and the API key.
 * No network, no API key, no cost. Run `npm run build` first (npm test does).
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLIP, TEST_KEY, inlineClip, interaction, savedPath, startRig } from "./helpers/fake-google.js";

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
        const started = await rig.call("veo_generate_video", {
            prompt: "a kite",
            duration: 4,
            resolution: "1080p",
            background: true,
        });
        assert.equal(rig.fake.creates()[0].body.background, true);
        assert.match(started.text, /Operation ID: v1_bg/);
        assert.match(started.text, /Estimated price: \$0\.42/);
        assert.match((await rig.call("veo_check_operation_status", { operationId: "v1_bg" })).text, /in progress/i);

        rig.fake.get = (id) => ({ json: interaction(id, "completed", inlineClip) });
        const done = await rig.call("veo_check_operation_status", { operationId: "v1_bg" });
        assert.ok(!done.isError, done.text);
        assert.deepEqual(fs.readFileSync(savedPath(done.text)), CLIP);
        assert.match(done.text, /Length: 4 s/);
        assert.match(done.text, /Resolution: 1080p/);

        const again = await rig.call("veo_check_operation_status", { operationId: "v1_bg" });
        assert.equal(savedPath(again.text), savedPath(done.text));
        assert.equal(fs.readdirSync(rig.outputDir).length, 1);
    });

    it("waits for the clip when not in background", async () => {
        rig.fake.create = () => ({ json: interaction("v1_w", "in_progress") });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(!isError, text);
        assert.ok(fs.existsSync(savedPath(text)));
    });

    it("says so when the operation is unknown", async () => {
        const { text, isError } = await rig.call("veo_check_operation_status", { operationId: "v1_none" });
        assert.ok(isError);
        assert.match(text, /Unknown operation/);
    });

    it("lists the clips and deletes them", async () => {
        assert.match((await rig.call("veo_get_video_history")).text, /No videos/);
        const first = savedPath((await rig.call("veo_generate_video", { prompt: "a kite" })).text);
        const second = savedPath((await rig.call("veo_generate_video", { prompt: "a boat" })).text);
        const history = (await rig.call("veo_get_video_history")).text;
        assert.ok(history.indexOf(second) < history.indexOf(first), "newest first");
        assert.match(history, /Length: 8 s/);

        const videoId = path.basename(first, ".mp4");
        assert.match((await rig.call("veo_cleanup", { videoId })).text, /Deleted: 1/);
        assert.ok(!fs.existsSync(first) && fs.existsSync(second));
        assert.match((await rig.call("veo_cleanup", { all: true })).text, /Deleted: 1/);
        assert.ok(!fs.existsSync(second));
    });
});

describe("download by address", () => {
    const uri = "https://elsewhere.example/v1beta/files/abc-123:download?alt=media";

    it("downloads from the API host only, whatever host the answer names", async () => {
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite", resolution: "4k" });
        assert.ok(!isError, text);
        assert.deepEqual(fs.readFileSync(savedPath(text)), CLIP);
        const download = rig.fake.requests.at(-1);
        assert.match(download.url, /\/files\/abc-123:download\?alt=media$/);
    });

    it("keeps the paid clip reachable when the download fails or breaks off", async () => {
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        rig.fake.get = (id) => ({ json: interaction(id, "completed", { uri }) });
        for (const broken of [
            { status: 403, json: { error: { message: "denied" } } },
            { bytes: CLIP, cut: true },
        ]) {
            rig.fake.download = () => broken;
            const failed = await rig.call("veo_generate_video", { prompt: "a kite" });
            assert.ok(failed.isError);
            assert.match(failed.text, /v1_u/);
            assert.deepEqual(fs.readdirSync(rig.outputDir), []);
        }

        rig.fake.download = () => ({ bytes: CLIP });
        const { text, isError } = await rig.call("veo_check_operation_status", { operationId: "v1_u" });
        assert.ok(!isError, text);
        assert.deepEqual(fs.readFileSync(savedPath(text)), CLIP);
    });
});

describe("API key", () => {
    it("works under either name", async () => {
        for (const name of ["GOOGLE_API_KEY", "GEMINI_API_KEY"]) {
            await restart({ [name]: TEST_KEY });
            const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
            assert.ok(!isError, text);
            assert.equal(rig.fake.requests[0].headers["x-goog-api-key"], TEST_KEY);
        }
    });

    it("names both variables when no key is set", async () => {
        await restart({});
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.match(text, /GOOGLE_API_KEY/);
        assert.match(text, /GEMINI_API_KEY/);
    });

    it("never puts the key in an address, an error or the log", async () => {
        const uri = "https://elsewhere.example/v1beta/files/abc:download?alt=media";
        rig.fake.create = () => ({ json: interaction("v1_u", "completed", { uri }) });
        await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(rig.fake.requests.every((r) => !r.url.includes(TEST_KEY)));

        const leak = `bad call https://x.example/?key=${TEST_KEY}`;
        const answers = [];
        rig.fake.create = () => ({ status: 400, json: { error: { message: leak } } });
        answers.push(await rig.call("veo_generate_video", { prompt: "a kite" }));
        rig.fake.create = () => ({ json: interaction("v1_f", "failed", undefined, { errors: [{ message: leak }] }) });
        answers.push(await rig.call("veo_generate_video", { prompt: "a kite" }));
        rig.fake.create = () => ({ json: interaction("v1_d", "completed", { uri }) });
        rig.fake.download = () => ({ status: 403, json: { error: { message: leak } } });
        answers.push(await rig.call("veo_generate_video", { prompt: "a kite" }));
        for (const { text, isError } of answers) {
            assert.ok(isError);
            assert.match(text, /bad call|could not be saved/);
            assert.ok(!text.includes(TEST_KEY), text);
        }
        assert.ok(!rig.stderr().includes(TEST_KEY));
    });

    it("does not show a malformed key, which the HTTP client quotes in its error", async () => {
        await restart({ GOOGLE_API_KEY: "first-half\nsecond-half" });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.doesNotMatch(text + rig.stderr(), /first-half|second-half/);
    });
});

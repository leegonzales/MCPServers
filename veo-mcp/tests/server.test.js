/**
 * Offline tests: the built server over stdio, against a fake Gemini API.
 * No network, no API key, no cost. Run `npm run build` first (npm test does).
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { CLIP, interaction, savedPath, startRig } from "./helpers/fake-google.js";

let rig;

beforeEach(async () => {
    rig = await startRig();
});
afterEach(async () => {
    await rig.stop();
});

describe("compatibility", () => {
    it("keeps the server name and the seven tool names", async () => {
        assert.equal(rig.client.getServerVersion().name, "veo-mcp");
        const names = (await rig.client.listTools()).tools.map((t) => t.name);
        for (const name of [
            "veo_generate_video",
            "veo_generate_from_image",
            "veo_generate_transition",
            "veo_extend_video",
            "veo_get_video_history",
            "veo_check_operation_status",
            "veo_cleanup",
        ]) {
            assert.ok(names.includes(name), `${name} is missing`);
        }
    });

    it("accepts the duration as a string, as the Veo version did", async () => {
        await rig.call("veo_generate_video", { prompt: "a kite", duration: "6" });
        assert.equal(rig.fake.creates()[0].body.response_format.duration, "6s");
    });

    it("answers an old Veo model name with the model to use, and sends nothing", async () => {
        for (const [tool, extra] of [
            ["veo_generate_video", {}],
            ["veo_generate_from_image", { imagePath: rig.image("a.png") }],
            ["veo_generate_transition", { firstFrame: rig.image("b.png"), lastFrame: rig.image("c.png") }],
        ]) {
            const { text, isError } = await rig.call(tool, {
                prompt: "a kite",
                model: "veo-3.1-generate-preview",
                ...extra,
            });
            assert.ok(isError);
            assert.match(text, /veo-3\.1-generate-preview/);
            assert.match(text, /shut down/);
            assert.match(text, /gemini-omni-1\.2-flash/);
        }
        assert.equal(rig.fake.requests.length, 0);
    });
});

describe("veo_generate_video", () => {
    it("sends the Omni request and saves the clip", async () => {
        const { text, isError } = await rig.call("veo_generate_video", {
            prompt: "a kite over a beach",
            duration: 3,
            resolution: "360p",
            aspectRatio: "9:16",
        });
        assert.ok(!isError, text);

        const { url, body } = rig.fake.creates()[0];
        assert.match(url, /\/interactions$/);
        assert.equal(body.model, "gemini-omni-1.2-flash");
        assert.equal(body.input, "a kite over a beach");
        assert.deepEqual(body.response_format, {
            type: "video",
            delivery: "uri",
            duration: "3s",
            resolution: "360p",
            aspect_ratio: "9:16",
        });

        const file = savedPath(text);
        assert.equal(path.dirname(file), rig.outputDir);
        assert.deepEqual(fs.readFileSync(file), CLIP);
        assert.match(text, /Length: 3 s/);
        assert.match(text, /Resolution: 360p/);
        assert.match(text, /Estimated price: \$0\.07/);
    });

    it("prices each resolution at Google's rate", async () => {
        for (const [resolution, price] of [
            ["360p", "0.23"],
            ["720p", "0.70"],
            ["1080p", "1.04"],
            ["4k", "2.09"],
        ]) {
            const { text } = await rig.call("veo_generate_video", { prompt: "a kite", duration: 10, resolution });
            assert.ok(text.includes(`Estimated price: $${price}`), text);
        }
    });

    it("puts things to avoid in the prompt, because Omni has no negative prompt", async () => {
        await rig.call("veo_generate_video", { prompt: "a kite", negativePrompt: "clouds" });
        assert.equal(rig.fake.creates()[0].body.input, "a kite\n\nDo not include: clouds");
    });

    it("refuses values outside the limits before it sends anything", async () => {
        for (const bad of [
            { duration: 2 },
            { duration: 16 },
            { duration: 3.5 },
            { resolution: "480p" },
            { aspectRatio: "1:1" },
        ]) {
            const { isError } = await rig.call("veo_generate_video", { prompt: "a kite", ...bad });
            assert.ok(isError, JSON.stringify(bad));
        }
        assert.equal(rig.fake.requests.length, 0);
    });

    it("never repeats a create call that failed, because each one can be billed", async () => {
        rig.fake.create = () => ({ status: 503, json: { error: { message: "overloaded" } } });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.match(text, /overloaded/);
        assert.equal(rig.fake.creates().length, 1);
    });

    it("warns that money may be spent when a failed create call is no clear refusal", async () => {
        const warning = /may have started and may cost money/;
        for (const unclear of [{ status: 503, json: { error: { message: "overloaded" } } }, { drop: true }]) {
            rig.fake.create = () => unclear;
            const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
            assert.ok(isError);
            assert.match(text, warning);
        }
        rig.fake.create = () => ({ status: 402, json: [{ error: { message: "no credit" } }] });
        assert.doesNotMatch((await rig.call("veo_generate_video", { prompt: "a kite" })).text, warning);
    });

    it("shows Google's reason when the API refuses the call", async () => {
        // The live API puts the error in a list, and the SDK then leaves the reason out.
        rig.fake.create = () => ({
            status: 400,
            json: [{ error: { code: 400, message: "Duration \"99s\" is not valid.", status: "INVALID_ARGUMENT" } }],
        });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.equal(text, 'Error: Google answered HTTP 400: Duration "99s" is not valid.');
    });

    it("passes on the reason when the generation fails", async () => {
        rig.fake.create = () => ({
            json: interaction("v1_x", "failed", undefined, { errors: [{ message: "blocked by safety filter" }] }),
        });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.match(text, /failed/);
        assert.match(text, /blocked by safety filter/);
    });

    it("reports a completed generation without a video as an error", async () => {
        rig.fake.create = () => ({ json: interaction("v1_x", "completed") });
        const { text, isError } = await rig.call("veo_generate_video", { prompt: "a kite" });
        assert.ok(isError);
        assert.match(text, /no video/i);
    });
});

describe("veo_generate_from_image and veo_generate_transition", () => {
    it("sends the image inline with its type", async () => {
        const { text, isError } = await rig.call("veo_generate_from_image", {
            imagePath: rig.image("pond.webp"),
            prompt: "ripples spread",
            duration: 15,
        });
        assert.ok(!isError, text);
        const [image, prompt] = rig.fake.creates()[0].body.input;
        assert.deepEqual(image, {
            type: "image",
            data: Buffer.from("bytes of pond.webp").toString("base64"),
            mime_type: "image/webp",
        });
        assert.match(prompt.text, /ripples spread/);
        assert.ok(fs.existsSync(savedPath(text)));
    });

    it("sends both frames in order", async () => {
        const { text, isError } = await rig.call("veo_generate_transition", {
            firstFrame: rig.image("day.png"),
            lastFrame: rig.image("night.jpg"),
            prompt: "night falls",
            duration: 10,
        });
        assert.ok(!isError, text);
        const [first, last, prompt] = rig.fake.creates()[0].body.input;
        assert.equal(Buffer.from(first.data, "base64").toString(), "bytes of day.png");
        assert.equal(Buffer.from(last.data, "base64").toString(), "bytes of night.jpg");
        assert.equal(last.mime_type, "image/jpeg");
        assert.match(prompt.text, /night falls/);
    });

    it("refuses more than 10 s with two frames, a missing file and a wrong type", async () => {
        const image = rig.image("a.png");
        const frames = { firstFrame: image, lastFrame: image, prompt: "x" };
        assert.ok((await rig.call("veo_generate_transition", { ...frames, duration: 11 })).isError);
        assert.match(
            (await rig.call("veo_generate_from_image", { imagePath: "/nope/a.png", prompt: "x" })).text,
            /not found/
        );
        assert.match(
            (await rig.call("veo_generate_from_image", { imagePath: rig.image("a.gif"), prompt: "x" })).text,
            /Unsupported image format/
        );
        assert.equal(rig.fake.requests.length, 0);
    });
});

describe("veo_extend_video and veo_edit_video", () => {
    async function makeClip(duration) {
        const { text } = await rig.call("veo_generate_video", { prompt: "a kite", duration, resolution: "360p" });
        return savedPath(text);
    }

    it("extends from the earlier interaction, and prices only the new seconds", async () => {
        const videoPath = await makeClip(5);
        const { text, isError } = await rig.call("veo_extend_video", { videoPath, prompt: "it lands", duration: 4 });
        assert.ok(!isError, text);
        const { body } = rig.fake.creates()[1];
        assert.equal(body.previous_interaction_id, "v1_1");
        assert.match(body.input, /^Extend this video.*it lands/s);
        assert.equal(body.response_format.duration, "4s");
        assert.equal(body.response_format.resolution, "360p");
        assert.match(text, /Length: 9 s/);
        assert.match(text, /Estimated price: \$0\.09/);
        assert.notEqual(savedPath(text), videoPath);
    });

    it("stops at 30 s in all", async () => {
        let videoPath = await makeClip(15);
        videoPath = savedPath((await rig.call("veo_extend_video", { videoPath, prompt: "x", duration: 10 })).text);
        const { text, isError } = await rig.call("veo_extend_video", { videoPath, prompt: "x", duration: 6 });
        assert.ok(isError);
        assert.match(text, /30 s/);
        assert.equal(rig.fake.creates().length, 2);
        assert.ok(!(await rig.call("veo_extend_video", { videoPath, prompt: "x", duration: 5 })).isError);
    });

    it("refuses a file that this session did not make", async () => {
        const { text, isError } = await rig.call("veo_extend_video", { videoPath: "/tmp/other.mp4", prompt: "x" });
        assert.ok(isError);
        assert.match(text, /this session/);
    });

    it("edits the last video by default, up to 15 s", async () => {
        assert.ok((await rig.call("veo_edit_video", { prompt: "make it blue" })).isError);
        const videoPath = await makeClip(15);
        const { text, isError } = await rig.call("veo_edit_video", { prompt: "make it blue" });
        assert.ok(!isError, text);
        const { body } = rig.fake.creates()[1];
        assert.equal(body.previous_interaction_id, "v1_1");
        assert.equal(body.input, "make it blue");
        assert.match(text, /Length: 15 s/);

        await rig.call("veo_extend_video", { videoPath, prompt: "x", duration: 3 });
        assert.match((await rig.call("veo_edit_video", { prompt: "make it red" })).text, /15 s/);
    });
});
